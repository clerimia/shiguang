import {
  machineViewInputSchema,
  newId,
  type MachineRpcMethod,
  type MachineRpcParamsMap,
  type MachineRpcResultMap,
  type MachineView,
} from "@shiguang/shared";
import type { ErrorCategory, LogLevel } from "../lib/logger";
import type { SessionPayload } from "../lib/session";

export type ViewAttachment = {
  kind: "desktop";
  side: "owner" | "daemon";
  mode: MachineView["mode"];
  nodeId: string;
  viewId: string;
  epoch: string;
  expires: number;
  sessionVersion: number;
};

export interface VisualRelayControl {
  getControl(nodeId: string): { epoch: string; methods?: MachineRpcMethod[] } | null;
  call<M extends MachineRpcMethod>(
    nodeId: string,
    method: M,
    params: MachineRpcParamsMap[M],
    timeoutMs?: number,
  ): Promise<MachineRpcResultMap[M]>;
  onEvent?: (
    level: LogLevel,
    event: string,
    opts: {
      correlationId?: string;
      errorCategory?: ErrorCategory;
      detail?: string;
      meta?: Record<string, unknown>;
    },
  ) => void;
}

const view = (ws: WebSocket) => ws.deserializeAttachment() as ViewAttachment;
const upgrade = (ws: WebSocket) => new Response(null, { status: 101, webSocket: ws });
const live = (ws: WebSocket) => ws.readyState === WebSocket.OPEN;
const close = (ws: WebSocket, code = 1000) => {
  try {
    ws.close(code);
  } catch {
    /* closed by the peer */
  }
};

/**
 * Binary JPEG / owner-input visual relay kept isolated from JSON RPC dispatch
 * and task transcripts. Logout closes both peers in revokeAllSessions.
 */
export class MachineVisualRelay {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly control: VisualRelayControl,
  ) {}

  closeAllViews() {
    for (const socket of this.ctx.getWebSockets("desktop")) close(socket);
  }

  closeViews(nodeId: string) {
    for (const socket of this.ctx.getWebSockets(`desktop:${nodeId}`)) close(socket);
  }

  closeView(id: string) {
    for (const socket of this.ctx.getWebSockets(`view:${id}`)) if (live(socket)) close(socket);
  }

  openView(nodeId: string, { kind, mode, space }: MachineView, session: SessionPayload): Response {
    const method = kind === "browser" ? "browser.view" : "desktop.open";
    const ctrl = this.control.getControl(nodeId);
    if (
      !ctrl ||
      !ctrl.methods?.includes(method) ||
      (mode === "control" && !ctrl.methods?.includes("view.release"))
    ) {
      return new Response(null, { status: 503 });
    }
    if (this.ctx.getWebSockets(`desktop:${nodeId}`).some(live)) {
      return new Response(null, { status: 409 });
    }
    const viewId = newId("view");
    const expires = Math.min(session.exp, Date.now() + 600_000);
    const data: ViewAttachment = {
      kind: "desktop",
      side: "owner",
      mode,
      nodeId,
      viewId,
      epoch: ctrl.epoch,
      expires,
      sessionVersion: session.ver,
    };
    const response = this.acceptView(data);
    this.ctx.waitUntil(
      this.control
        .call(nodeId, method, { spaceId: space === "2" ? 2 : 1, viewId, mode }, 15_000)
        .then(() => {
          if (this.ctx.getWebSockets(`view:${viewId}`).filter(live).length !== 2) {
            this.closeView(viewId);
          }
        })
        .catch(() => this.closeView(viewId)),
    );
    setTimeout(() => this.closeView(viewId), Math.max(0, expires - Date.now()));
    return response;
  }

  attachDesktop(nodeId: string, viewId: string): Response {
    if (!/^view_[a-z0-9]+$/i.test(viewId) || viewId.length > 80) {
      return new Response(null, { status: 403 });
    }
    const peers = this.ctx.getWebSockets(`view:${viewId}`).filter(live);
    const peer = peers[0];
    const data = peer && view(peer);
    const ctrl = this.control.getControl(nodeId);
    if (
      !ctrl ||
      !data ||
      peers.length !== 1 ||
      data.side !== "owner" ||
      data.nodeId !== nodeId ||
      data.epoch !== ctrl.epoch ||
      data.expires <= Date.now()
    ) {
      return new Response(null, { status: 403 });
    }
    return this.acceptView({ ...data, side: "daemon" });
  }

  relay(ws: WebSocket, data: ViewAttachment, raw: string | ArrayBuffer) {
    const peer = this.ctx
      .getWebSockets(`view:${data.viewId}`)
      .find((s) => live(s) && view(s).side !== data.side);
    if (!peer || !live(ws) || data.expires <= Date.now() || view(peer).epoch !== data.epoch) {
      return this.closeView(data.viewId);
    }
    try {
      const ctrl = this.control.getControl(data.nodeId);
      if (!ctrl || ctrl.epoch !== data.epoch || !live(peer)) {
        return this.closeView(data.viewId);
      }
      if (data.side === "owner") {
        if (
          data.mode !== "control" ||
          typeof raw !== "string" ||
          raw.length > 4096 ||
          new TextEncoder().encode(raw).length > 4096
        ) {
          return this.closeView(data.viewId);
        }
        const input = machineViewInputSchema.parse(JSON.parse(raw));
        peer.send(JSON.stringify(input));
        return;
      }
      if (typeof raw === "string" || raw.byteLength > 4 * 1024 * 1024) {
        return this.closeView(data.viewId);
      }
      const bytes = new Uint8Array(raw);
      if (
        bytes[0] !== 0xff ||
        bytes[1] !== 0xd8 ||
        bytes.at(-2) !== 0xff ||
        bytes.at(-1) !== 0xd9
      ) {
        return this.closeView(data.viewId);
      }
      peer.send(raw);
    } catch {
      this.control.onEvent?.("warn", "machine.visual_relay_closed", {
        correlationId: data.viewId,
        errorCategory: "machine",
        detail: "relay_validation_failed",
        meta: { nodeId: data.nodeId, viewId: data.viewId, side: data.side },
      });
      this.closeView(data.viewId);
    }
  }

  closed(ws: WebSocket, data: ViewAttachment) {
    close(ws);
    this.closeView(data.viewId);
  }

  private acceptView(data: ViewAttachment) {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [`desktop:${data.nodeId}`, `view:${data.viewId}`, "desktop"]);
    server.serializeAttachment(data);
    return upgrade(client);
  }
}
