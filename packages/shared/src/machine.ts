import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Brain <-> Personal Linux VPS Machine WebSocket RPC Protocol (v1 + v2)   */
/* ------------------------------------------------------------------ */

export const MACHINE_PROTOCOL_VERSION = 2 as const;
export const MACHINE_DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MACHINE_MAX_EXEC_TIMEOUT_MS = 120_000;
export const MACHINE_DEFAULT_MAX_OUTPUT_BYTES = 65_536;
export const MACHINE_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

export const MACHINE_V1_METHODS = [
  "list",
  "read",
  "write",
  "exec",
  "stat",
  "read_artifact_bytes",
] as const;
export const machineCapabilityMethodSchema = z.enum([
  ...MACHINE_V1_METHODS,
  "process.start",
  "process.get",
  "process.wait",
  "process.cancel",
  "process.list",
  "browser",
  "browser.view",
  "view.release",
  "maintenance",
  "desktop.open",
  "transfer.put",
]);
export type MachineRpcMethod = z.infer<typeof machineCapabilityMethodSchema>;

export const machineNodeStatusSchema = z.enum(["offline", "online", "connecting", "error"]);
export type MachineNodeStatus = z.infer<typeof machineNodeStatusSchema>;

export const machineRoleSchema = z.enum(["primary", "server", "companion"]);
export type MachineRole = z.infer<typeof machineRoleSchema>;

export const machineTrustModeSchema = z.enum(["autonomous", "confirm_high_risk"]);
export type MachineTrustMode = z.infer<typeof machineTrustModeSchema>;

export const defaultTrustModeForRole = (role: MachineRole): MachineTrustMode =>
  role === "primary" ? "autonomous" : "confirm_high_risk";

export const machineRiskLevelSchema = z.enum(["low", "medium", "high", "critical"]);
export type MachineRiskLevel = z.infer<typeof machineRiskLevelSchema>;

export const machineRiskAssessmentSchema = z.object({
  level: machineRiskLevelSchema,
  reason: z.string(),
  requiresApproval: z.boolean(),
});
export type MachineRiskAssessment = z.infer<typeof machineRiskAssessmentSchema>;

/* ------------------------------------------------------------------ */
/* Handshake & Heartbeat                                               */
/* ------------------------------------------------------------------ */

export const machineHelloSchema = z.object({
  type: z.literal("hello"),
  protocolVersion: z.union([z.literal(1), z.literal(MACHINE_PROTOCOL_VERSION)]),
  nodeId: z.string().min(1).max(128).optional(),
  hostname: z.string().min(1).max(255),
  platform: z.string().min(1).max(64),
  nodeVersion: z.string().min(1).max(64),
  workspace: z.string().min(1).max(1024),
  capabilities: z.array(machineCapabilityMethodSchema),
  autoUpdate: z.boolean().optional(),
});
export type MachineHello = z.infer<typeof machineHelloSchema>;

export const machineHeartbeatSchema = z.object({
  type: z.literal("heartbeat"),
  timestamp: z.number().int().nonnegative(),
  hostname: z.string().min(1).max(255),
  platform: z.string().min(1).max(64),
  nodeVersion: z.string().min(1).max(64),
  workspace: z.string().min(1).max(1024),
  uptimeSec: z.number().nonnegative(),
  diskFreeMb: z.number().nonnegative().nullable(),
});
export type MachineHeartbeat = z.infer<typeof machineHeartbeatSchema>;

export const machineHeartbeatAckSchema = z.object({
  type: z.literal("heartbeat_ack"),
  timestamp: z.number().int().nonnegative(),
});
export type MachineHeartbeatAck = z.infer<typeof machineHeartbeatAckSchema>;

/* ------------------------------------------------------------------ */
/* RPC Requests (Brain -> Machine)                                     */
/* ------------------------------------------------------------------ */

export const machineListParamsSchema = z.object({
  path: z.string().max(1024).default("."),
  recursive: z.boolean().default(false),
  maxEntries: z.number().int().min(1).max(2000).default(200),
});
export type MachineListParams = z.infer<typeof machineListParamsSchema>;

export const machineReadParamsSchema = z.object({
  path: z.string().min(1).max(1024),
  offset: z.number().int().nonnegative().default(0),
  maxBytes: z.number().int().min(1).max(1_048_576).default(262_144),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
});
export type MachineReadParams = z.infer<typeof machineReadParamsSchema>;

export const machineWriteParamsSchema = z.object({
  path: z.string().min(1).max(1024),
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  createDirs: z.boolean().default(true),
  append: z.boolean().default(false),
});
export type MachineWriteParams = z.infer<typeof machineWriteParamsSchema>;

export const machineExecParamsSchema = z.object({
  command: z.string().min(1).max(16_384),
  cwd: z.string().max(1024).optional(),
  timeoutMs: z
    .number()
    .int()
    .min(100)
    .max(MACHINE_MAX_EXEC_TIMEOUT_MS)
    .default(MACHINE_DEFAULT_EXEC_TIMEOUT_MS),
  maxOutputBytes: z.number().int().min(1024).max(262_144).default(MACHINE_DEFAULT_MAX_OUTPUT_BYTES),
  env: z.record(z.string(), z.string()).optional(),
});
export type MachineExecParams = z.infer<typeof machineExecParamsSchema>;

export const machineStatParamsSchema = z.object({
  path: z.string().min(1).max(1024),
});
export type MachineStatParams = z.infer<typeof machineStatParamsSchema>;

export const machineReadArtifactBytesParamsSchema = z.object({
  path: z.string().min(1).max(1024),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(MACHINE_MAX_ARTIFACT_BYTES)
    .default(MACHINE_MAX_ARTIFACT_BYTES),
});
export type MachineReadArtifactBytesParams = z.infer<typeof machineReadArtifactBytesParamsSchema>;

const rpcIdSchema = z.string().min(1).max(128);

export const machineBrowserSchema = z
  .object({
    action: z.enum([
      "list",
      "open",
      "snapshot",
      "navigate",
      "click",
      "fill",
      "handoff",
      "resume",
      "close",
    ]),
    spaceId: z.union([z.literal(1), z.literal(2)]).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    url: z.string().max(4096).optional(),
    ref: z.string().max(256).optional(),
    text: z.string().max(8192).optional(),
  })
  .strict();
export type MachineBrowserInput = z.infer<typeof machineBrowserSchema>;
export const machineBrowserResultSchema = z.object({
  text: z.string().max(65536),
  spaces: z
    .array(z.object({ id: z.number().int(), name: z.string(), ownership: z.string() }))
    .optional(),
});
export type MachineBrowserResult = z.infer<typeof machineBrowserResultSchema>;

const viewParams = z
  .object({
    viewId: rpcIdSchema,
    spaceId: z.union([z.literal(1), z.literal(2)]),
    mode: z.enum(["observe", "control"]),
  })
  .strict();
const desktopOpenParams = viewParams.extend({ spaceId: z.literal(1) });
const unitCoordinate = z.number().min(0).max(1);
export const machineViewInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), x: unitCoordinate, y: unitCoordinate }).strict(),
  z
    .object({
      type: z.literal("key"),
      key: z.enum([
        "Backspace",
        "Tab",
        "Enter",
        "Escape",
        "Delete",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
      ]),
    })
    .strict(),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(512) }).strict(),
  z.object({ type: z.literal("scroll"), delta: z.number().int().min(-1000).max(1000) }).strict(),
]);
const processOwner = z.string().min(1).max(256);
const processQuery = z
  .object({
    owner: processOwner,
    processId: rpcIdSchema,
    afterSeq: z.number().int().nonnegative().optional(),
    waitMs: z.number().int().min(0).max(20_000).optional(),
  })
  .strict();
export const machineProcessStartSchema = z
  .object({
    owner: processOwner,
    idempotencyKey: z.string().min(1).max(256),
    executable: z.string().min(1).max(1024),
    argv: z.array(z.string().max(16384)).max(128).optional(),
    cwd: z.string().max(1024).optional(),
    timeoutMs: z.number().int().min(100).max(MACHINE_MAX_EXEC_TIMEOUT_MS).optional(),
  })
  .strict();
const processResult = z.object({
  processId: rpcIdSchema,
  state: z.enum(["running", "exited", "failed", "timed_out", "cancelled"]),
  exitCode: z.number().int().nullable(),
  nextSeq: z.number().int().nonnegative(),
  truncated: z.boolean(),
  events: z.array(
    z.object({
      seq: z.number().int().nonnegative(),
      channel: z.enum(["stdout", "stderr"]),
      data: z.string(),
    }),
  ),
});
export type MachineProcessResult = z.infer<typeof processResult>;
const request = <M extends MachineRpcMethod, S extends z.ZodType>(method: M, params: S) =>
  z.object({ type: z.literal("rpc_request"), id: rpcIdSchema, method: z.literal(method), params });
const params = {
  list: machineListParamsSchema,
  read: machineReadParamsSchema,
  write: machineWriteParamsSchema,
  exec: machineExecParamsSchema,
  stat: machineStatParamsSchema,
  read_artifact_bytes: machineReadArtifactBytesParamsSchema,
  "process.start": machineProcessStartSchema,
  "process.get": processQuery,
  "process.wait": processQuery,
  "process.cancel": processQuery,
  "process.list": z.object({ owner: processOwner }).strict(),
  browser: machineBrowserSchema.extend({
    owner: processOwner.optional(),
    userControl: z.boolean().optional(),
  }),
  "desktop.open": desktopOpenParams,
  "browser.view": viewParams,
  "view.release": z.object({}).strict(),
  maintenance: z
    .object({ action: z.enum(["update", "uninstall", "enable_updates", "disable_updates"]) })
    .strict(),
  "transfer.put": z
    .object({
      path: z.string().min(1).max(1024),
      contentBase64: z.string().max(14_000_000),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
} satisfies Record<MachineRpcMethod, z.ZodType>;
export const machineRpcRequestSchema = z.discriminatedUnion("method", [
  request("list", params["list"]),
  request("read", params["read"]),
  request("write", params["write"]),
  request("exec", params["exec"]),
  request("stat", params["stat"]),
  request("read_artifact_bytes", params["read_artifact_bytes"]),
  request("process.start", params["process.start"]),
  request("process.get", params["process.get"]),
  request("process.wait", params["process.wait"]),
  request("process.cancel", params["process.cancel"]),
  request("process.list", params["process.list"]),
  request("browser", params["browser"]),
  request("desktop.open", params["desktop.open"]),
  request("browser.view", params["browser.view"]),
  request("view.release", params["view.release"]),
  request("maintenance", params.maintenance),
  request("transfer.put", params["transfer.put"]),
]);
export type MachineRpcRequest = z.infer<typeof machineRpcRequestSchema>;

/* ------------------------------------------------------------------ */
/* RPC Results & Responses (Machine -> Brain)                          */
/* ------------------------------------------------------------------ */

export const machineEntryKindSchema = z.enum(["file", "dir", "symlink", "other"]);
export type MachineEntryKind = z.infer<typeof machineEntryKindSchema>;

export const machineListEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: machineEntryKindSchema,
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string(),
});
export type MachineListEntry = z.infer<typeof machineListEntrySchema>;

export const machineListResultSchema = z.object({
  path: z.string(),
  entries: z.array(machineListEntrySchema),
  truncated: z.boolean(),
});
export type MachineListResult = z.infer<typeof machineListResultSchema>;

export const machineReadResultSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]),
  sizeBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type MachineReadResult = z.infer<typeof machineReadResultSchema>;

export const machineWriteResultSchema = z.object({
  path: z.string(),
  bytesWritten: z.number().int().nonnegative(),
});
export type MachineWriteResult = z.infer<typeof machineWriteResultSchema>;

export const machineExecResultSchema = z.object({
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().int().nonnegative(),
  timedOut: z.boolean(),
  truncated: z.boolean(),
});
export type MachineExecResult = z.infer<typeof machineExecResultSchema>;

export const machineStatResultSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  kind: machineEntryKindSchema.nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  mode: z.number().int().nonnegative().nullable(),
  modifiedAt: z.string().nullable(),
});
export type MachineStatResult = z.infer<typeof machineStatResultSchema>;

export const machineReadArtifactBytesResultSchema = z.object({
  path: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string(),
  contentBase64: z.string(),
});
export type MachineReadArtifactBytesResult = z.infer<typeof machineReadArtifactBytesResultSchema>;

export const machineRpcResultSchemas = {
  list: machineListResultSchema,
  read: machineReadResultSchema,
  write: machineWriteResultSchema,
  exec: machineExecResultSchema,
  stat: machineStatResultSchema,
  read_artifact_bytes: machineReadArtifactBytesResultSchema,
  "process.start": processResult,
  "process.get": processResult,
  "process.wait": processResult,
  "process.cancel": processResult,
  "process.list": z.object({ items: z.array(processResult) }),
  browser: machineBrowserResultSchema,
  "desktop.open": z.object({ opened: z.literal(true) }),
  "browser.view": z.object({ opened: z.literal(true) }),
  "view.release": z.object({ released: z.literal(true) }),
  maintenance: z.object({ accepted: z.literal(true) }),
  "transfer.put": z.object({
    path: z.string(),
    bytesWritten: z.number().int().nonnegative(),
    sha256: z.string(),
  }),
} satisfies Record<MachineRpcMethod, z.ZodType>;
export type MachineRpcResultMap = {
  [M in MachineRpcMethod]: z.infer<(typeof machineRpcResultSchemas)[M]>;
};
export type MachineRpcParamsMap = { [M in MachineRpcMethod]: z.infer<(typeof params)[M]> };

export const machineRpcErrorCodeSchema = z.enum([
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
export type MachineRpcErrorCode = z.infer<typeof machineRpcErrorCodeSchema>;

export const machineRpcErrorSchema = z.object({
  code: machineRpcErrorCodeSchema,
  message: z.string(),
});
export type MachineRpcError = z.infer<typeof machineRpcErrorSchema>;

const response = <M extends MachineRpcMethod>(method: M) =>
  z.object({
    type: z.literal("rpc_response"),
    id: rpcIdSchema,
    ok: z.literal(true),
    method: z.literal(method),
    result: machineRpcResultSchemas[method],
  });
export const machineRpcSuccessResponseSchema = z.discriminatedUnion("method", [
  response("list"),
  response("read"),
  response("write"),
  response("exec"),
  response("stat"),
  response("read_artifact_bytes"),
  response("process.start"),
  response("process.get"),
  response("process.wait"),
  response("process.cancel"),
  response("process.list"),
  response("browser"),
  response("desktop.open"),
  response("browser.view"),
  response("view.release"),
  response("maintenance"),
  response("transfer.put"),
]);
export type MachineRpcSuccessResponse = z.infer<typeof machineRpcSuccessResponseSchema>;

export const machineRpcErrorResponseSchema = z.object({
  type: z.literal("rpc_response"),
  id: rpcIdSchema,
  ok: z.literal(false),
  method: machineCapabilityMethodSchema.optional(),
  error: machineRpcErrorSchema,
});
export type MachineRpcErrorResponse = z.infer<typeof machineRpcErrorResponseSchema>;

export const machineRpcResponseSchema = z.union([
  machineRpcSuccessResponseSchema,
  machineRpcErrorResponseSchema,
]);
export type MachineRpcResponse = z.infer<typeof machineRpcResponseSchema>;

/* ------------------------------------------------------------------ */
/* Unified Wire Frame (bidirectional over /api/machine/ws)             */
/* ------------------------------------------------------------------ */

export const machineWsFrameSchema = z.union([
  machineHelloSchema,
  machineHeartbeatSchema,
  machineHeartbeatAckSchema,
  machineRpcRequestSchema,
  machineRpcResponseSchema,
]);
export type MachineWsFrame = z.infer<typeof machineWsFrameSchema>;
