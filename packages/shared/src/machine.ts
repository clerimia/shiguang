import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Brain <-> Personal Linux VPS Machine WebSocket RPC Protocol (v1 + v2)   */
/* ------------------------------------------------------------------ */

export const MACHINE_PROTOCOL_VERSION = 2 as const;
/** Hello protocol versions this server accepts. Bump the maximum only for a breaking wire change. */
export const MACHINE_PROTOCOL_MIN_VERSION = 1 as const;
export const MACHINE_PROTOCOL_MAX_VERSION = MACHINE_PROTOCOL_VERSION;
/**
 * Oldest signed Go client this server still dispatches ordinary RPCs to. Older
 * clients stay connected so the owner can still request a verified update.
 * The recommended version is the instance's pinned MACHINE_RELEASE_VERSION.
 */
export const MACHINE_CLIENT_MINIMUM_VERSION = "v0.1.0";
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
  "browser",
  "browser.view",
  "view.release",
  "maintenance",
  "desktop.open",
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

const knownMethods: ReadonlySet<string> = new Set(machineCapabilityMethodSchema.options);

export const machineHelloSchema = z.object({
  type: z.literal("hello"),
  protocolVersion: z
    .number()
    .int()
    .min(MACHINE_PROTOCOL_MIN_VERSION)
    .max(MACHINE_PROTOCOL_MAX_VERSION),
  nodeId: z.string().min(1).max(128).optional(),
  hostname: z.string().min(1).max(255),
  platform: z.string().min(1).max(64),
  nodeVersion: z.string().min(1).max(64),
  workspace: z.string().min(1).max(1024),
  // Tolerant reader: an upgraded client may declare methods a rolled-back server
  // does not know. Drop them instead of refusing the whole connection.
  capabilities: z
    .array(z.string().min(1).max(64))
    .max(64)
    .transform((list) => list.filter((m): m is MachineRpcMethod => knownMethods.has(m))),
  autoUpdate: z.boolean().optional(),
});
export type MachineHello = z.infer<typeof machineHelloSchema>;

/* ------------------------------------------------------------------ */
/* Client version policy (mirrored by the Go client's releaseNumber)   */
/* ------------------------------------------------------------------ */

/** Canonical vX.Y.Z only: no prerelease, build metadata, leading zeros or floating tags. */
export function parseMachineRelease(value: string): [number, number, number] | null {
  const match = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

const compareRelease = (a: [number, number, number], b: [number, number, number]) =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Whether a signed client at `current` may move to `offered`. Never downgrades. */
export function machineReleaseIsNewer(offered: string, current: string): boolean {
  const next = parseMachineRelease(offered);
  const now = parseMachineRelease(current);
  return Boolean(next && now && compareRelease(next, now) > 0);
}

export type MachineClientStatus = "current" | "update_recommended" | "unsupported" | "unknown";
export type MachineClientPolicy = { minimum: string; recommended?: string | null };

export function machineClientStatus(
  nodeVersion: string,
  policy: MachineClientPolicy = { minimum: MACHINE_CLIENT_MINIMUM_VERSION },
): MachineClientStatus {
  const version = parseMachineRelease(nodeVersion);
  const minimum = parseMachineRelease(policy.minimum);
  if (!version || !minimum) return "unknown";
  if (compareRelease(version, minimum) < 0) return "unsupported";
  const recommended = policy.recommended ? parseMachineRelease(policy.recommended) : null;
  return recommended && compareRelease(version, recommended) < 0 ? "update_recommended" : "current";
}

/**
 * Methods the server may call on this connection. v1 is the Node reference
 * client; v2 clients below the minimum version are only offered `maintenance`.
 */
export function machineHelloMethods(
  hello: MachineHello,
  policy: MachineClientPolicy = { minimum: MACHINE_CLIENT_MINIMUM_VERSION },
): MachineRpcMethod[] {
  if (hello.protocolVersion === 1) {
    return MACHINE_V1_METHODS.filter((m) => hello.capabilities.includes(m));
  }
  if (machineClientStatus(hello.nodeVersion, policy) === "unsupported") {
    return hello.capabilities.filter((m) => m === "maintenance");
  }
  return [...new Set(hello.capabilities)];
}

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
const request = <M extends MachineRpcMethod, S extends z.ZodType>(method: M, params: S) =>
  z.object({ type: z.literal("rpc_request"), id: rpcIdSchema, method: z.literal(method), params });
const params = {
  list: machineListParamsSchema,
  read: machineReadParamsSchema,
  write: machineWriteParamsSchema,
  exec: machineExecParamsSchema,
  stat: machineStatParamsSchema,
  read_artifact_bytes: machineReadArtifactBytesParamsSchema,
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
} satisfies Record<MachineRpcMethod, z.ZodType>;
export const machineRpcRequestSchema = z.discriminatedUnion("method", [
  request("list", params["list"]),
  request("read", params["read"]),
  request("write", params["write"]),
  request("exec", params["exec"]),
  request("stat", params["stat"]),
  request("read_artifact_bytes", params["read_artifact_bytes"]),
  request("browser", params["browser"]),
  request("desktop.open", params["desktop.open"]),
  request("browser.view", params["browser.view"]),
  request("view.release", params["view.release"]),
  request("maintenance", params.maintenance),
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
  browser: machineBrowserResultSchema,
  "desktop.open": z.object({ opened: z.literal(true) }),
  "browser.view": z.object({ opened: z.literal(true) }),
  "view.release": z.object({ released: z.literal(true) }),
  maintenance: z.object({ accepted: z.literal(true) }),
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
  response("browser"),
  response("desktop.open"),
  response("browser.view"),
  response("view.release"),
  response("maintenance"),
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
