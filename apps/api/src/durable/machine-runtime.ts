import {
  MACHINE_V1_METHODS,
  machineRpcRequestSchema,
  machineWsFrameSchema,
  machineViewInputSchema,
  type MachineView,
  newId,
  toIso,
  type MachineNode,
  type MachineRpcMethod,
  type MachineRpcParamsMap,
  type MachineRpcResultMap,
  type WsFrame,
} from "@shiguang/shared";
import { ApiError, badRequest, notFound } from "../lib/errors";
import type { SessionPayload } from "../lib/session";
import { updateMachineTelemetry } from "./repos/capabilities";
import { listMachines } from "./repos/machines";
import type { SqliteDatabase } from "./sqlite";

type Connection = {
  kind: "machine";
  nodeId: string;
  epoch: string;
  version?: number;
  methods?: MachineRpcMethod[];
  autoUpdate?: boolean;
};
type View = {
  kind: "desktop";
  side: "owner" | "daemon";
  mode: MachineView["mode"];
  nodeId: string;
  viewId: string;
  epoch: string;
  expires: number;
  sessionVersion: number;
};
export type MachineAttachment = Connection | View;
type Pending = {
  epoch: string;
  method: MachineRpcMethod;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
};
const link = (ws: WebSocket) => ws.deserializeAttachment() as Connection;
const view = (ws: WebSocket) => ws.deserializeAttachment() as View;
const upgrade = (ws: WebSocket) => new Response(null, { status: 101, webSocket: ws });
const live = (ws: WebSocket) => ws.readyState === WebSocket.OPEN;
const close = (ws: WebSocket, code = 1000) => {
  try {
    ws.close(code);
  } catch {
    /* closed by the peer */
  }
};

/** Explicit targets fail closed. Implicit selection is deterministic and only for the first operation. */
export function selectMachine(nodes: MachineNode[], method: MachineRpcMethod, target?: string) {
  const supports = (node: MachineNode) =>
    node.enabled && node.status === "online" && node.capabilities?.includes(method);
  if (target !== undefined) {
    const node = nodes.find((item) => item.id === target);
    if (!node) throw notFound("指定的电脑不存在");
    if (!node.enabled || node.status !== "online")
      throw new ApiError(503, "MACHINE_OFFLINE", "指定的电脑不在线");
    if (!supports(node)) throw badRequest(`指定的电脑不支持 ${method}`);
    return node.id;
  }
  const node = nodes.find((item) => item.role === "primary" && supports(item));
  if (!node) throw new ApiError(503, "MACHINE_OFFLINE", `没有支持 ${method} 的在线专属电脑`);
  return node.id;
}

/** The DO socket attachments, not this object's memory, are the live device directory. */
export class MachineRuntime {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly db: SqliteDatabase,
    private readonly now: () => number,
    private readonly broadcast: (frame: WsFrame) => Promise<boolean>,
  ) {}

  private socket(id: string) {
    return this.ctx.getWebSockets(`machine:${id}`).find(live);
  }

  isOnline(nodeId: string) {
    const current = this.socket(nodeId);
    return Boolean(current && link(current).version);
  }

  withConnection(node: MachineNode): MachineNode {
    const socket = node.enabled && this.socket(node.id);
    const data = socket ? link(socket) : undefined;
    return {
      ...node,
      status: data?.version ? "online" : socket ? "connecting" : "offline",
      protocol_version: data?.version,
      auto_update: data?.autoUpdate,
      capabilities: data?.methods ?? [],
    };
  }

  async list(): Promise<MachineNode[]> {
    return (await listMachines(this.db)).map((node) => this.withConnection(node));
  }

  async select(method: MachineRpcMethod, target?: string) {
    return selectMachine(await this.list(), method, target);
  }

  private rejectEpoch(epoch: string) {
    for (const [id, entry] of this.pending) {
      if (entry.epoch !== epoch) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new ApiError(503, "MACHINE_DISCONNECTED", "电脑已断开，操作结果未知"));
    }
  }

  closeAllViews() {
    for (const socket of this.ctx.getWebSockets("desktop")) close(socket);
  }

  closeViews(nodeId: string) {
    for (const socket of this.ctx.getWebSockets(`desktop:${nodeId}`)) close(socket);
  }

  disconnect(nodeId: string) {
    this.closeViews(nodeId);
    for (const socket of this.ctx.getWebSockets("machine")) {
      const attachment = link(socket);
      if (attachment.nodeId !== nodeId) continue;
      this.rejectEpoch(attachment.epoch);
      close(socket, 4003);
    }
  }

  connect(nodeId: string, viewId: string | null): Response {
    if (viewId !== null) return this.attachDesktop(nodeId, viewId);
    this.disconnect(nodeId);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, ["machine", `machine:${nodeId}`]);
    server.serializeAttachment({
      kind: "machine",
      nodeId,
      epoch: newId("conn"),
    } satisfies Connection);
    return upgrade(client);
  }

  async call<M extends MachineRpcMethod>(
    nodeId: string,
    method: M,
    params: MachineRpcParamsMap[M],
    timeoutMs = 35_000,
  ): Promise<MachineRpcResultMap[M]> {
    const socket = this.socket(nodeId);
    if (!socket) throw new ApiError(503, "MACHINE_OFFLINE", "电脑未连接");
    const { epoch, methods } = link(socket);
    if (!methods?.includes(method)) throw badRequest(`电脑不支持 ${method}`);
    const id = newId("rpc");
    const request = machineRpcRequestSchema.safeParse({ type: "rpc_request", id, method, params });
    if (!request.success) throw badRequest(`电脑操作参数无效：${method}`);
    if (
      request.data.method === "browser" &&
      request.data.params.action === "handoff" &&
      !methods.includes("view.release")
    ) {
      throw badRequest("电脑不支持 view.release");
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ApiError(504, "MACHINE_TIMEOUT", `电脑调用 ${method} 超时，操作结果未知`));
      }, timeoutMs);
      this.pending.set(id, {
        epoch,
        method,
        timer,
        reject,
        resolve: (result) => {
          if (request.data.method === "maintenance") {
            const { action } = request.data.params;
            if (action === "disable_updates" || action === "enable_updates") {
              socket.serializeAttachment({
                ...link(socket),
                autoUpdate: action === "enable_updates",
              } satisfies Connection);
            }
          }
          resolve(result as MachineRpcResultMap[M]);
        },
      });
      try {
        socket.send(JSON.stringify(request.data));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async receive(ws: WebSocket, data: MachineAttachment, raw: string | ArrayBuffer) {
    if (data.kind === "desktop") return this.relay(ws, data, raw);
    const { nodeId, epoch } = data;
    const current = this.socket(nodeId);
    if (!current || !epoch || link(current).epoch !== epoch) return close(ws, 4003);
    if (typeof raw !== "string") return close(ws, 4000);
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return close(ws, 4000);
    }
    const frame = machineWsFrameSchema.safeParse(json);
    if (!frame.success) return close(ws, 4000);
    const msg = frame.data;
    if (msg.type === "hello") {
      if (data.version) return close(ws, 4000);
      const methods =
        msg.protocolVersion === 1
          ? MACHINE_V1_METHODS.filter((m) => msg.capabilities.includes(m))
          : msg.capabilities;
      ws.serializeAttachment({
        ...data,
        version: msg.protocolVersion,
        methods,
        autoUpdate: methods.includes("maintenance") ? msg.autoUpdate : undefined,
      } satisfies Connection);
    } else if (!data.version) return close(ws, 4000);
    if (msg.type === "rpc_response") {
      const pending = this.pending.get(msg.id);
      if (!pending || pending.epoch !== epoch || (msg.method && pending.method !== msg.method))
        return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new ApiError(500, msg.error.code, msg.error.message));
      return;
    }
    if (msg.type !== "heartbeat" && msg.type !== "hello") return close(ws, 4000);
    const now = this.now();
    if (msg.type === "heartbeat")
      ws.send(JSON.stringify({ type: "heartbeat_ack", timestamp: now }));
    await updateMachineTelemetry(
      this.db,
      nodeId,
      {
        status: "online",
        hostname: msg.hostname,
        platform: msg.platform,
        nodeVersion: msg.nodeVersion,
        workspaceRoot: msg.workspace,
        lastHeartbeatAt: now,
        ...(msg.type === "heartbeat"
          ? { uptimeSec: msg.uptimeSec, diskFreeMb: msg.diskFreeMb }
          : {}),
      },
      now,
    );
    await this.broadcast({
      type: "machine.status_update",
      node_id: nodeId,
      status: "online",
      hostname: msg.hostname,
      last_heartbeat_at: toIso(now),
    });
  }

  async closed(ws: WebSocket, data: MachineAttachment) {
    close(ws);
    if (data.kind === "desktop") return this.closeView(data.viewId);
    this.rejectEpoch(data.epoch);
    const replacement = this.socket(data.nodeId);
    if (replacement && link(replacement).epoch !== data.epoch) return;
    this.closeViews(data.nodeId);
    const now = this.now();
    await updateMachineTelemetry(this.db, data.nodeId, { status: "offline" }, now);
    await this.broadcast({
      type: "machine.status_update",
      node_id: data.nodeId,
      status: "offline",
    });
  }

  // Keep screen pixels and user input off the JSON RPC and task transcript.
  openView(nodeId: string, { kind, mode, space }: MachineView, session: SessionPayload): Response {
    const method = kind === "browser" ? "browser.view" : "desktop.open";
    const control = this.socket(nodeId);
    if (
      !control ||
      !link(control).methods?.includes(method) ||
      (mode === "control" && !link(control).methods?.includes("view.release"))
    )
      return new Response(null, { status: 503 });
    if (this.ctx.getWebSockets(`desktop:${nodeId}`).some(live))
      return new Response(null, { status: 409 });
    const viewId = newId("view");
    const expires = Math.min(session.exp, Date.now() + 600_000);
    const data: View = {
      kind: "desktop",
      side: "owner",
      mode,
      nodeId,
      viewId,
      epoch: link(control).epoch,
      expires,
      sessionVersion: session.ver,
    };
    const response = this.acceptView(data);
    this.ctx.waitUntil(
      this.call(nodeId, method, { spaceId: space === "2" ? 2 : 1, viewId, mode }, 15_000)
        .then(() => {
          if (this.ctx.getWebSockets(`view:${viewId}`).filter(live).length !== 2)
            this.closeView(viewId);
        })
        .catch(() => this.closeView(viewId)),
    );
    setTimeout(() => this.closeView(viewId), Math.max(0, expires - Date.now()));
    return response;
  }

  private acceptView(data: View) {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [`desktop:${data.nodeId}`, `view:${data.viewId}`, "desktop"]);
    server.serializeAttachment(data);
    return upgrade(client);
  }
  private attachDesktop(nodeId: string, viewId: string) {
    if (!/^view_[a-z0-9]+$/i.test(viewId) || viewId.length > 80)
      return new Response(null, { status: 403 });
    const peers = this.ctx.getWebSockets(`view:${viewId}`).filter(live);
    const peer = peers[0];
    const data = peer && view(peer);
    const control = this.socket(nodeId);
    if (
      !control ||
      !data ||
      peers.length !== 1 ||
      data.side !== "owner" ||
      data.nodeId !== nodeId ||
      data.epoch !== link(control).epoch ||
      data.expires <= Date.now()
    )
      return new Response(null, { status: 403 });
    return this.acceptView({ ...data, side: "daemon" });
  }
  private closeView(id: string) {
    for (const socket of this.ctx.getWebSockets(`view:${id}`)) if (live(socket)) close(socket);
  }
  // Logout closes both peers in revokeAllSessions. Do not read SQLite on every frame.
  private relay(ws: WebSocket, data: View, raw: string | ArrayBuffer) {
    const peer = this.ctx
      .getWebSockets(`view:${data.viewId}`)
      .find((s) => live(s) && view(s).side !== data.side);
    if (!peer || !live(ws) || data.expires <= Date.now() || view(peer).epoch !== data.epoch)
      return this.closeView(data.viewId);
    try {
      const control = this.socket(data.nodeId);
      if (!control || link(control).epoch !== data.epoch || !live(peer))
        return this.closeView(data.viewId);
      if (data.side === "owner") {
        if (
          data.mode !== "control" ||
          typeof raw !== "string" ||
          raw.length > 4096 ||
          new TextEncoder().encode(raw).length > 4096
        )
          return this.closeView(data.viewId);
        const input = machineViewInputSchema.parse(JSON.parse(raw));
        peer.send(JSON.stringify(input));
        return;
      }
      if (typeof raw === "string" || raw.byteLength > 4 * 1024 * 1024)
        return this.closeView(data.viewId);
      const bytes = new Uint8Array(raw);
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)
        return this.closeView(data.viewId);
      peer.send(raw);
    } catch {
      this.closeView(data.viewId);
    }
  }
}
