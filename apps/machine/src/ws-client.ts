import { createHmac } from "node:crypto";
import type { MachineConfig } from "./config.js";
import type {
  BrainToMachineMessage,
  MachineHeartbeat,
  MachineMethod,
  MachineRpcErrorCode,
  MachineRpcRequest,
  MachineRpcResponse,
  MachineToBrainMessage,
  WsConnectionState,
} from "./protocol.js";
import { collectHeartbeat, collectHello } from "./system-info.js";

export type RpcHandler = (
  method: MachineMethod,
  params: Record<string, unknown>,
  requestId: string,
) => Promise<unknown>;

export interface MachineWsClientOptions {
  config: MachineConfig;
  startedAtMs: number;
  onRpc: RpcHandler;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  WebSocketImpl?: typeof globalThis.WebSocket;
}

export interface WsClientStatus {
  state: WsConnectionState;
  wsUrlConfigured: boolean;
  connectedAt: string | null;
  lastHeartbeatAt: string | null;
  lastHeartbeatAckAt: string | null;
  lastError: string | null;
  reconnectAttempts: number;
  rpcCount: number;
}

const VALID_ERROR_CODES = new Set<MachineRpcErrorCode>([
  "BAD_REQUEST",
  "PATH_OUTSIDE_WORKSPACE",
  "NOT_FOUND",
  "IS_DIRECTORY",
  "PERMISSION_DENIED",
  "TOO_LARGE",
  "TIMEOUT",
  "EXEC_FAILED",
  "INTERNAL_ERROR",
]);

function normalizeErrorCode(raw: unknown): MachineRpcErrorCode {
  if (typeof raw === "string" && VALID_ERROR_CODES.has(raw as MachineRpcErrorCode)) {
    return raw as MachineRpcErrorCode;
  }
  return "INTERNAL_ERROR";
}

export function buildAuthHeaders(
  machineId: string,
  token: string,
  nowMs = Date.now(),
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Machine-Id": machineId,
  };
  if (token) {
    const ts = String(nowMs);
    const sig = createHmac("sha256", token).update(`${machineId}:${ts}`).digest("hex");
    headers["Authorization"] = `Bearer ${token}`;
    headers["X-Machine-Timestamp"] = ts;
    headers["X-Machine-Signature"] = sig;
  }
  return headers;
}

interface NodeWebSocketConstructor {
  new (
    url: string | URL,
    protocolsOrOptions?: string | string[] | { headers?: Record<string, string> },
  ): WebSocket;
}

export class MachineWsClient {
  private readonly config: MachineConfig;
  private readonly startedAtMs: number;
  private readonly onRpc: RpcHandler;
  private readonly logger: NonNullable<MachineWsClientOptions["logger"]>;
  private readonly WsCtor: NodeWebSocketConstructor;

  private state: WsConnectionState = "unconfigured";
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  private connectedAt: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private lastHeartbeatAckAt: string | null = null;
  private lastError: string | null = null;
  private reconnectAttempts = 0;
  private rpcCount = 0;
  private lastLoggedError = "";

  constructor(options: MachineWsClientOptions) {
    this.config = options.config;
    this.startedAtMs = options.startedAtMs;
    this.onRpc = options.onRpc;
    this.logger = options.logger ?? {
      info: (m) => console.log(`[machine-ws] ${m}`),
      warn: (m) => console.warn(`[machine-ws] ${m}`),
      error: (m) => console.error(`[machine-ws] ${m}`),
    };
    this.WsCtor = (options.WebSocketImpl ??
      globalThis.WebSocket) as unknown as NodeWebSocketConstructor;
  }

  getStatus(): WsClientStatus {
    return {
      state: this.state,
      wsUrlConfigured: this.config.wsUrl.length > 0,
      connectedAt: this.connectedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastHeartbeatAckAt: this.lastHeartbeatAckAt,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      rpcCount: this.rpcCount,
    };
  }

  start(): void {
    this.stopping = false;
    if (!this.config.wsUrl) {
      this.state = "unconfigured";
      this.logger.info(
        "MACHINE_WS_URL is not set; running in standby mode (health endpoint active)",
      );
      return;
    }
    this.connect();
  }

  stop(): void {
    this.stopping = true;
    this.state = "stopped";
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "daemon shutdown");
      } catch {
        // Ignore close errors during shutdown.
      }
      this.ws = null;
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendJson(payload: MachineToBrainMessage): void {
    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return;
    this.ws.send(JSON.stringify(payload));
  }

  private sendHello(): void {
    this.sendJson(collectHello(this.config));
  }

  private async sendHeartbeat(): Promise<void> {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      const hb: MachineHeartbeat = await collectHeartbeat(this.config, this.startedAtMs);
      this.sendJson(hb);
      this.lastHeartbeatAt = new Date(hb.timestamp).toISOString();
    } catch (err) {
      this.logger.warn(`heartbeat failed: ${(err as Error).message}`);
    }
  }

  private connect(): void {
    if (this.stopping || !this.config.wsUrl) return;
    this.clearTimers();
    this.state = this.reconnectAttempts === 0 ? "connecting" : "reconnecting";

    let targetUrl: URL;
    try {
      targetUrl = new URL(this.config.wsUrl);
      if (targetUrl.protocol !== "ws:" && targetUrl.protocol !== "wss:") {
        throw new Error(`Unsupported WebSocket protocol: ${targetUrl.protocol}`);
      }
      if (!targetUrl.searchParams.has("machineId")) {
        targetUrl.searchParams.set("machineId", this.config.machineId);
      }
    } catch (err) {
      this.lastError = (err as Error).message;
      this.state = "reconnecting";
      this.logErrorThrottled(`invalid ws url: ${this.lastError}`);
      this.scheduleReconnect();
      return;
    }

    const headers = buildAuthHeaders(this.config.machineId, this.config.token);

    let ws: WebSocket;
    try {
      ws = new this.WsCtor(targetUrl.toString(), { headers });
    } catch (err) {
      this.lastError = (err as Error).message;
      this.logErrorThrottled(`failed to construct WebSocket: ${this.lastError}`);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.ws !== ws || this.stopping) return;
      this.state = "connected";
      this.connectedAt = new Date().toISOString();
      this.lastError = null;
      this.lastLoggedError = "";
      this.reconnectAttempts = 0;
      this.logger.info(`connected to ${targetUrl.origin}${targetUrl.pathname}`);

      this.sendHello();
      void this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        void this.sendHeartbeat();
      }, this.config.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    });

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws || this.stopping) return;
      void this.handleMessage(event.data);
    });

    ws.addEventListener("error", (event) => {
      if (this.ws !== ws) return;
      const ev = event as { message?: unknown; error?: unknown };
      const detail =
        typeof ev?.message === "string" && ev.message
          ? ev.message
          : ev?.error instanceof Error
            ? ev.error.message
            : "WebSocket connection error";
      this.lastError = detail;
    });

    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.stopping) return;

      const reason = event.reason ? ` (${event.reason})` : "";
      const summary = `connection closed: code=${event.code}${reason}`;
      if (!this.lastError) this.lastError = summary;
      this.logErrorThrottled(summary);
      this.state = "reconnecting";
      this.scheduleReconnect();
    });
  }

  private logErrorThrottled(message: string): void {
    // Avoid spamming logs on repeated identical failures; log first occurrence and every 10th retry.
    if (message !== this.lastLoggedError || this.reconnectAttempts % 10 === 0) {
      this.lastLoggedError = message;
      this.logger.warn(`${message} (attempt ${this.reconnectAttempts + 1})`);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopping) return;
    const exp = Math.min(
      this.config.reconnectBaseMs * 2 ** this.reconnectAttempts,
      this.config.reconnectMaxMs,
    );
    const jitter = Math.floor(Math.random() * Math.min(1_000, exp * 0.25));
    const delayMs = exp + jitter;
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private async handleMessage(raw: unknown): Promise<void> {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString("utf8");
    } else if (ArrayBuffer.isView(raw)) {
      text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
    } else {
      return;
    }

    let msg: BrainToMachineMessage;
    try {
      msg = JSON.parse(text) as BrainToMachineMessage;
    } catch {
      this.logger.warn("ignored non-JSON message from brain");
      return;
    }

    if (!msg || typeof msg !== "object" || !("type" in msg)) return;

    if (msg.type === "heartbeat_ack") {
      const ts = typeof msg.timestamp === "number" ? msg.timestamp : Date.now();
      this.lastHeartbeatAckAt = new Date(ts).toISOString();
      return;
    }

    if (msg.type === "rpc_request") {
      await this.handleRpcRequest(msg);
    }
  }

  private async handleRpcRequest(req: MachineRpcRequest): Promise<void> {
    if (!req.id || !req.method) return;
    this.rpcCount += 1;
    let response: MachineRpcResponse;
    try {
      const result = await this.onRpc(req.method, req.params ?? {}, req.id);
      response = {
        type: "rpc_response",
        id: req.id,
        ok: true,
        method: req.method,
        result,
      };
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown };
      response = {
        type: "rpc_response",
        id: req.id,
        ok: false,
        method: req.method,
        error: {
          code: normalizeErrorCode(e?.code),
          message: typeof e?.message === "string" ? e.message : String(err),
        },
      };
    }
    this.sendJson(response);
  }
}
