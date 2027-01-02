import {
  MACHINE_V1_METHODS,
  machineRpcRequestSchema,
  machineWsFrameSchema,
  newId,
  toIso,
  type MachineNode,
  type MachineRpcMethod,
  type MachineRpcParamsMap,
  type MachineRpcResultMap,
  type MachineView,
  type WsFrame,
} from "@shiguang/shared";
import { selectMachine } from "../agent/machine-policy";
import { ApiError, badRequest } from "../lib/errors";
import type { ErrorCategory, LogLevel } from "../lib/logger";
import type { SessionPayload } from "../lib/session";
import { MachineVisualRelay, type ViewAttachment } from "./machine-visual-relay";
import { listMachines, updateMachineTelemetry } from "./repos/machines";
import type { SqliteDatabase } from "./sqlite";

export { selectMachine };

type Connection = {
  kind: "machine";
  nodeId: string;
  epoch: string;
  version?: number;
  methods?: MachineRpcMethod[];
  autoUpdate?: boolean;
};

export type MachineAttachment = Connection | ViewAttachment;

type Pending = {
  epoch: string;
  method: MachineRpcMethod;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
};

const link = (ws: WebSocket) => ws.deserializeAttachment() as Connection;
const upgrade = (ws: WebSocket) => new Response(null, { status: 101, webSocket: ws });
const live = (ws: WebSocket) => ws.readyState === WebSocket.OPEN;
const close = (ws: WebSocket, code = 1000) => {
  try {
    ws.close(code);
  } catch {
    /* closed by the peer */
  }
};

export type MachineRuntimeLogger = (
  level: LogLevel,
  event: string,
  opts: {
    correlationId?: string;
    durationMs?: number;
    errorCategory?: ErrorCategory;
    errorCode?: string;
    detail?: string;
    meta?: Record<string, unknown>;
  },
) => void;

/** The DO socket attachments, not this object's memory, are the live device directory. */
export class MachineRuntime {
  private readonly pending = new Map<string, Pending>();
  private readonly visualRelay: MachineVisualRelay;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly db: SqliteDatabase,
    private readonly now: () => number,
    private readonly broadcast: (frame: WsFrame) => Promise<boolean>,
    private readonly getSessionVersion: () => Promise<number>,
    private readonly onEvent?: MachineRuntimeLogger,
  ) {
    this.visualRelay = new MachineVisualRelay(ctx, {
      getControl: (nodeId) => {
        const socket = this.socket(nodeId);
        if (!socket) return null;
        const { epoch, methods } = link(socket);
        return { epoch, ...(methods ? { methods } : {}) };
      },
      call: (nodeId, method, params, timeoutMs) => this.call(nodeId, method, params, timeoutMs),
      ...(onEvent ? { onEvent } : {}),
    });
  }

  private socket(id: string) {
    return this.ctx.getWebSockets(`machine:${id}`).find(live);
  }

  isOnline(nodeId: string) {
    const current = this.socket(nodeId);
    return Boolean(current && link(current).version);
  }

  setAutoUpdate(nodeId: string, autoUpdate: boolean) {
    const socket = this.socket(nodeId);
    if (!socket) return;
    socket.serializeAttachment({ ...link(socket), autoUpdate } satisfies Connection);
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

  async select(
    method: MachineRpcMethod,
    target?: string,
    boundTarget?: string | null,
    role?: MachineNode["role"] | null,
  ) {
    return selectMachine(await this.list(), method, target, boundTarget, role);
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
    this.visualRelay.closeAllViews();
  }

  closeViews(nodeId: string) {
    this.visualRelay.closeViews(nodeId);
  }

  disconnect(nodeId: string) {
    this.visualRelay.closeViews(nodeId);
    for (const socket of this.ctx.getWebSockets("machine")) {
      const attachment = link(socket);
      if (attachment.nodeId !== nodeId) continue;
      this.rejectEpoch(attachment.epoch);
      close(socket, 4003);
    }
  }

  disconnectAll() {
    this.visualRelay.closeAllViews();
    for (const socket of this.ctx.getWebSockets("machine")) {
      const attachment = link(socket);
      this.rejectEpoch(attachment.epoch);
      close(socket, 4003);
    }
  }

  connect(nodeId: string, viewId: string | null): Response {
    if (viewId !== null) return this.visualRelay.attachDesktop(nodeId, viewId);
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
    const start = Date.now();
    const id = newId("rpc");
    const socket = this.socket(nodeId);
    if (!socket) {
      this.onEvent?.("warn", "machine.rpc_failed", {
        correlationId: id,
        durationMs: 0,
        errorCategory: "machine",
        errorCode: "MACHINE_OFFLINE",
        detail: `machine_offline:${method}`,
        meta: { nodeId, method },
      });
      throw new ApiError(503, "MACHINE_OFFLINE", "电脑未连接");
    }
    const { epoch, methods } = link(socket);
    if (!methods?.includes(method)) throw badRequest(`电脑不支持 ${method}`);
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
        this.onEvent?.("error", "machine.rpc_failed", {
          correlationId: id,
          durationMs: Date.now() - start,
          errorCategory: "machine",
          errorCode: "MACHINE_TIMEOUT",
          detail: `machine_timeout:${method}`,
          meta: { nodeId, method },
        });
        reject(new ApiError(504, "MACHINE_TIMEOUT", `电脑调用 ${method} 超时，操作结果未知`));
      }, timeoutMs);
      this.pending.set(id, {
        epoch,
        method,
        timer,
        reject: (err) => {
          this.onEvent?.("error", "machine.rpc_failed", {
            correlationId: id,
            durationMs: Date.now() - start,
            errorCategory: "machine",
            errorCode: err instanceof ApiError ? err.code : "MACHINE_RPC_ERROR",
            detail: `machine_rpc_error:${method}`,
            meta: { nodeId, method },
          });
          reject(err);
        },
        resolve: (result) => resolve(result as MachineRpcResultMap[M]),
      });
      try {
        socket.send(JSON.stringify(request.data));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.onEvent?.("error", "machine.rpc_failed", {
          correlationId: id,
          durationMs: Date.now() - start,
          errorCategory: "machine",
          errorCode: "MACHINE_SEND_ERROR",
          detail: `machine_send_error:${method}`,
          meta: { nodeId, method },
        });
        reject(error);
      }
    });
  }

  async receive(ws: WebSocket, data: MachineAttachment, raw: string | ArrayBuffer) {
    if (data.kind === "desktop") {
      if (data.sessionVersion !== (await this.getSessionVersion())) {
        this.visualRelay.closeView(data.viewId);
        return;
      }
      return this.visualRelay.relay(ws, data, raw);
    }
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
      this.onEvent?.("info", "machine.connected", {
        correlationId: nodeId,
        errorCategory: "none",
        detail: "machine_connected",
        meta: { nodeId, protocolVersion: msg.protocolVersion, platform: msg.platform },
      });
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
    if (data.kind === "desktop") return this.visualRelay.closed(ws, data);
    close(ws);
    this.rejectEpoch(data.epoch);
    const replacement = this.socket(data.nodeId);
    if (replacement && link(replacement).epoch !== data.epoch) return;
    this.visualRelay.closeViews(data.nodeId);
    const now = this.now();
    await updateMachineTelemetry(this.db, data.nodeId, { status: "offline" }, now);
    this.onEvent?.("warn", "machine.disconnected", {
      correlationId: data.nodeId,
      errorCategory: "machine",
      detail: "machine_disconnected",
      meta: { nodeId: data.nodeId },
    });
    await this.broadcast({
      type: "machine.status_update",
      node_id: data.nodeId,
      status: "offline",
    });
  }

  openView(nodeId: string, params: MachineView, session: SessionPayload): Response {
    return this.visualRelay.openView(nodeId, params, session);
  }
}
