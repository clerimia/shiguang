/**
 * Wire protocol v1 for ShiGuang Brain <-> Personal VPS Machine WebSocket RPC.
 * Zero-dependency mirror of `packages/shared/src/machine.ts` (`machineWsFrameSchema`).
 */

export const MACHINE_PROTOCOL_VERSION = 1 as const;
export const MACHINE_DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MACHINE_MAX_EXEC_TIMEOUT_MS = 120_000;
export const MACHINE_DEFAULT_MAX_OUTPUT_BYTES = 65_536;
export const MACHINE_MAX_READ_BYTES = 1_048_576;
export const MACHINE_DEFAULT_READ_BYTES = 262_144;
export const MACHINE_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

export type MachineMethod = "list" | "read" | "write" | "exec" | "stat" | "read_artifact_bytes";

export const ALL_MACHINE_CAPABILITIES: MachineMethod[] = [
  "list",
  "read",
  "write",
  "exec",
  "stat",
  "read_artifact_bytes",
];

export type MachineEntryKind = "file" | "dir" | "symlink" | "other";

export type RiskLevel = "low" | "medium" | "high" | "critical";

export interface RiskAssessment {
  level: RiskLevel;
  reason: string;
  requiresApproval: boolean;
}

export type MachineRpcErrorCode =
  | "BAD_REQUEST"
  | "PATH_OUTSIDE_WORKSPACE"
  | "NOT_FOUND"
  | "IS_DIRECTORY"
  | "PERMISSION_DENIED"
  | "TOO_LARGE"
  | "TIMEOUT"
  | "EXEC_FAILED"
  | "INTERNAL_ERROR";

/* ------------------------------------------------------------------ */
/* Handshake & Heartbeat                                               */
/* ------------------------------------------------------------------ */

export interface MachineHello {
  type: "hello";
  protocolVersion: typeof MACHINE_PROTOCOL_VERSION;
  nodeId?: string;
  hostname: string;
  platform: string;
  nodeVersion: string;
  workspace: string;
  capabilities: MachineMethod[];
}

export interface MachineHeartbeat {
  type: "heartbeat";
  timestamp: number;
  hostname: string;
  platform: string;
  nodeVersion: string;
  workspace: string;
  uptimeSec: number;
  diskFreeMb: number | null;
}

export interface MachineHeartbeatAck {
  type: "heartbeat_ack";
  timestamp: number;
}

/* ------------------------------------------------------------------ */
/* RPC Params & Results                                                */
/* ------------------------------------------------------------------ */

export interface MachineListParams {
  path?: string;
  recursive?: boolean;
  maxEntries?: number;
}

export interface MachineListEntry {
  name: string;
  path: string;
  kind: MachineEntryKind;
  sizeBytes: number;
  modifiedAt: string;
}

export interface MachineListResult {
  path: string;
  entries: MachineListEntry[];
  truncated: boolean;
}

export interface MachineReadParams {
  path: string;
  offset?: number;
  maxBytes?: number;
  encoding?: "utf8" | "base64";
}

export interface MachineReadResult {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  sizeBytes: number;
  truncated: boolean;
}

export interface MachineWriteParams {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
  createDirs?: boolean;
  append?: boolean;
}

export interface MachineWriteResult {
  path: string;
  bytesWritten: number;
}

export interface MachineStatParams {
  path: string;
}

export interface MachineStatResult {
  path: string;
  exists: boolean;
  kind: MachineEntryKind | null;
  sizeBytes: number | null;
  mode: number | null;
  modifiedAt: string | null;
}

export interface MachineReadArtifactBytesParams {
  path: string;
  maxBytes?: number;
}

export interface MachineReadArtifactBytesResult {
  path: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  contentBase64: string;
}

export interface MachineExecParams {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string>;
}

export interface MachineExecResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

/* ------------------------------------------------------------------ */
/* RPC Envelopes                                                       */
/* ------------------------------------------------------------------ */

export interface MachineRpcRequest {
  type: "rpc_request";
  id: string;
  method: MachineMethod;
  params?: Record<string, unknown>;
}

export interface MachineRpcError {
  code: MachineRpcErrorCode;
  message: string;
}

export interface MachineRpcSuccessResponse {
  type: "rpc_response";
  id: string;
  ok: true;
  method: MachineMethod;
  result: unknown;
}

export interface MachineRpcErrorResponse {
  type: "rpc_response";
  id: string;
  ok: false;
  method?: MachineMethod;
  error: MachineRpcError;
}

export type MachineRpcResponse = MachineRpcSuccessResponse | MachineRpcErrorResponse;

export type BrainToMachineMessage = MachineRpcRequest | MachineHeartbeatAck;

export type MachineToBrainMessage = MachineHello | MachineHeartbeat | MachineRpcResponse;

export type WsConnectionState =
  "unconfigured" | "connecting" | "connected" | "reconnecting" | "stopped";
