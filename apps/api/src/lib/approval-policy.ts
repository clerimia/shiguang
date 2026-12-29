import type { RiskLevel } from "@shiguang/shared";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type ApprovalDecision = Exclude<ApprovalStatus, "pending">;

export const APPROVAL_SCOPE_DIGEST_KEY = "_scope_digest";

const MACHINE_APPROVAL_TOOLS = new Set(["machine_exec", "machine_write", "machine_browser"]);
const TERMINAL_RUN_STATUSES = new Set(["cancelled", "done", "failed", "skipped"]);
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface ApprovalSnapshot {
  id?: string;
  session_id?: string;
  task_id: string | null;
  run_id: string | null;
  tool_task_id: number | null;
  authorized_machine_id: string | null;
  tool_name: string;
  tool_call_id: string;
  params_json: string;
  edited_params_json?: string | null;
  status?: ApprovalStatus;
  expires_at: number;
  risk_level?: RiskLevel;
}

export interface ApprovalRunBinding {
  task_id: string;
  authorized_machine_id: string | null;
  status?: string;
}

export type MachineApprovalValidationResult =
  { ok: true; machineId: string } | { ok: false; reason: string };

export type McpApprovalValidationResult =
  { ok: true; serverId: string; toolName: string } | { ok: false; reason: string };

export const isMachineApprovalTool = (toolName: string): boolean =>
  MACHINE_APPROVAL_TOOLS.has(toolName);

export const isTerminalRunStatus = (status: string | undefined): boolean =>
  typeof status === "string" && TERMINAL_RUN_STATUSES.has(status);

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const readPayloadNodeId = (params: Record<string, unknown>): string | null =>
  nonEmpty(params.node_id) ? params.node_id.trim() : null;

export const parseApprovalJson = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export const stripInternalApprovalParams = (
  params: Record<string, unknown>,
): Record<string, unknown> => {
  if (!(APPROVAL_SCOPE_DIGEST_KEY in params)) return params;
  const copy = { ...params };
  delete copy[APPROVAL_SCOPE_DIGEST_KEY];
  return copy;
};

export const attachApprovalScopeDigest = (
  params: Record<string, unknown>,
  scopeDigest: string,
): Record<string, unknown> => ({
  ...stripInternalApprovalParams(params),
  [APPROVAL_SCOPE_DIGEST_KEY]: scopeDigest,
});

export const canonicalizeApprovalValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeApprovalValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const next = record[key];
      if (next !== undefined) {
        out[key] = canonicalizeApprovalValue(next);
      }
    }
    return out;
  }
  return value;
};

export const readMcpArgumentsObject = (value: unknown): Record<string, unknown> => {
  const parsed: unknown = typeof value === "string" && value.trim() ? JSON.parse(value) : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("arguments_json 不是合法 JSON 对象。");
  }
  return parsed as Record<string, unknown>;
};

export const normalizeMachineExecCwd = (cwd: unknown): string =>
  typeof cwd === "string" && cwd.length > 0 ? cwd : ".";

const normalizeBrowserUrl = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
};

/**
 * 构建用于 SHA-256 授权摘要的规范化设备参数范围（不含数据库依赖，也不写入公开卡片）。
 */
export const normalizeMachineApprovalScope = (
  toolName: string,
  args: Record<string, unknown>,
  nodeId: string,
): Record<string, unknown> | null => {
  const trimmedNodeId = nodeId.trim();
  if (!trimmedNodeId) return null;
  if (toolName === "machine_exec") {
    if (typeof args.command !== "string") return null;
    if (args.timeout_ms !== undefined && args.timeout_ms !== null) {
      if (typeof args.timeout_ms !== "number" || !Number.isFinite(args.timeout_ms)) return null;
    }
    return {
      tool: "machine_exec",
      node_id: trimmedNodeId,
      command: args.command,
      cwd: normalizeMachineExecCwd(args.cwd),
      timeout_ms: args.timeout_ms ?? null,
    };
  }
  if (toolName === "machine_write") {
    if (typeof args.path !== "string" || typeof args.content !== "string") return null;
    return {
      tool: "machine_write",
      node_id: trimmedNodeId,
      path: args.path,
      content: args.content,
      append: Boolean(args.append),
    };
  }
  if (toolName === "machine_browser") {
    if (typeof args.action !== "string") return null;
    return {
      tool: "machine_browser",
      node_id: trimmedNodeId,
      action: args.action,
      spaceId: args.spaceId ?? 1,
      name: args.name ?? null,
      url: normalizeBrowserUrl(args.url),
      ref: args.ref ?? null,
      text: args.text ?? null,
    };
  }
  return null;
};

export const normalizeMcpApprovalScope = (
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> => ({
  tool: "mcp_call",
  server_id: serverId.trim(),
  tool_name: toolName.trim(),
  arguments: canonicalizeApprovalValue(args),
});

export const computeApprovalScopeDigest = async (
  scope: Record<string, unknown>,
): Promise<string> => {
  const canonicalJson = JSON.stringify(canonicalizeApprovalValue(scope));
  const bytes = new TextEncoder().encode(canonicalJson);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

export const isValidScopeDigest = (value: unknown): value is string =>
  typeof value === "string" && SHA256_HEX_PATTERN.test(value);

export const readStoredScopeDigest = (paramsJson: string): string | null => {
  const payload = parseApprovalJson<Record<string, unknown>>(paramsJson, {});
  const digest = payload[APPROVAL_SCOPE_DIGEST_KEY];
  return isValidScopeDigest(digest) ? digest : null;
};

const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
};

const checkBoundRun = (
  approval: Pick<ApprovalSnapshot, "task_id" | "run_id">,
  boundRun: ApprovalRunBinding | null | undefined,
  options: { requireActiveRun?: boolean; expectedMachineId?: string },
): string | null => {
  if (boundRun === undefined) return null;
  if (!boundRun) {
    return "审批关联的任务运行不存在";
  }
  if (approval.task_id !== null && boundRun.task_id !== approval.task_id) {
    return "审批关联的任务与运行上下文不一致";
  }
  if (
    options.expectedMachineId !== undefined &&
    boundRun.authorized_machine_id !== options.expectedMachineId
  ) {
    return "审批目标设备与任务运行绑定设备不一致";
  }
  if (options.requireActiveRun && isTerminalRunStatus(boundRun.status)) {
    return "关联任务运行已结束，无法继续执行";
  }
  return null;
};

export function validateMachineApprovalSnapshot(
  approval: Pick<
    ApprovalSnapshot,
    | "task_id"
    | "run_id"
    | "tool_task_id"
    | "authorized_machine_id"
    | "tool_name"
    | "tool_call_id"
    | "params_json"
    | "expires_at"
  >,
  context: {
    taskId?: string | null;
    runId?: string | null;
    toolTaskId?: number | null;
    toolName?: string;
    toolCallId?: string;
    machineId?: string | null;
    boundRun?: ApprovalRunBinding | null;
    now?: number;
    requireScopeDigest?: boolean;
    requireActiveRun?: boolean;
  } = {},
): MachineApprovalValidationResult {
  if (
    !nonEmpty(approval.task_id) ||
    !nonEmpty(approval.run_id) ||
    approval.tool_task_id === null ||
    !Number.isFinite(approval.tool_task_id) ||
    !nonEmpty(approval.tool_call_id) ||
    !Number.isFinite(approval.expires_at)
  ) {
    return { ok: false, reason: "审批授权快照不完整，请重新发起审批" };
  }
  if (context.now !== undefined && approval.expires_at <= context.now) {
    return { ok: false, reason: "审批已超过 48 小时有效期，未执行高风险操作。" };
  }
  if (!nonEmpty(approval.authorized_machine_id)) {
    return { ok: false, reason: "审批缺少必需的设备授权绑定，请重新发起审批" };
  }
  const machineId = approval.authorized_machine_id.trim();
  const payload = parseApprovalJson<Record<string, unknown>>(approval.params_json, {});
  const payloadNodeId = readPayloadNodeId(payload);
  if (!payloadNodeId || payloadNodeId !== machineId) {
    return { ok: false, reason: "审批参数目标设备与授权绑定不一致" };
  }
  if (
    (context.requireScopeDigest ?? true) &&
    !isValidScopeDigest(payload[APPROVAL_SCOPE_DIGEST_KEY])
  ) {
    return { ok: false, reason: "审批缺少完整参数授权摘要，请重新发起审批" };
  }
  const runError = checkBoundRun(approval, context.boundRun, {
    requireActiveRun: context.requireActiveRun,
    expectedMachineId: machineId,
  });
  if (runError) return { ok: false, reason: runError };
  if (context.taskId !== undefined && context.taskId !== approval.task_id) {
    return { ok: false, reason: "审批关联的任务与当前执行上下文不一致" };
  }
  if (context.runId !== undefined && context.runId !== approval.run_id) {
    return { ok: false, reason: "审批关联的运行与当前执行上下文不一致" };
  }
  if (context.toolTaskId !== undefined && context.toolTaskId !== approval.tool_task_id) {
    return { ok: false, reason: "审批工具任务标识与当前执行上下文不一致" };
  }
  if (context.toolName !== undefined && context.toolName !== approval.tool_name) {
    return { ok: false, reason: "审批工具与当前执行工具不一致" };
  }
  if (context.toolCallId !== undefined && context.toolCallId !== approval.tool_call_id) {
    return { ok: false, reason: "审批工具调用标识与当前请求不一致" };
  }
  if (context.machineId !== undefined && context.machineId !== machineId) {
    return { ok: false, reason: "审批目标设备与当前任务绑定设备不一致" };
  }
  return { ok: true, machineId };
}

export async function matchesApprovedMachineArguments(
  toolName: string,
  paramsJson: string,
  args: Record<string, unknown>,
  expectedNodeId?: string,
): Promise<boolean> {
  const approved = parseApprovalJson<Record<string, unknown>>(paramsJson, {});
  const approvedNodeId = readPayloadNodeId(approved);
  if (!approvedNodeId) return false;
  if (expectedNodeId !== undefined && expectedNodeId.trim() !== approvedNodeId) return false;
  if (args.node_id !== undefined && String(args.node_id).trim() !== approvedNodeId) return false;

  const storedDigest = approved[APPROVAL_SCOPE_DIGEST_KEY];
  if (!isValidScopeDigest(storedDigest)) return false;

  if (toolName === "machine_exec") {
    if (
      typeof approved.command !== "string" ||
      args.command !== approved.command ||
      normalizeMachineExecCwd(args.cwd) !== normalizeMachineExecCwd(approved.cwd)
    ) {
      return false;
    }
  } else if (toolName === "machine_write") {
    if (typeof approved.path !== "string" || args.path !== approved.path) {
      return false;
    }
  } else if (toolName === "machine_browser") {
    if (
      typeof approved.action !== "string" ||
      args.action !== approved.action ||
      (args.spaceId ?? 1) !== (approved.spaceId ?? 1)
    ) {
      return false;
    }
  } else {
    return false;
  }

  const scope = normalizeMachineApprovalScope(toolName, args, approvedNodeId);
  if (!scope) return false;
  const actualDigest = await computeApprovalScopeDigest(scope);
  return constantTimeEqual(actualDigest, storedDigest);
}

export function validateMcpApprovalSnapshot(
  approval: Pick<
    ApprovalSnapshot,
    | "session_id"
    | "task_id"
    | "run_id"
    | "tool_task_id"
    | "authorized_machine_id"
    | "tool_name"
    | "tool_call_id"
    | "params_json"
    | "expires_at"
  >,
  context: {
    sessionId?: string;
    taskId?: string | null;
    runId?: string | null;
    toolTaskId?: number | null;
    toolName?: string;
    toolCallId?: string;
    serverId?: string;
    mcpToolName?: string;
    boundRun?: ApprovalRunBinding | null;
    now?: number;
    requireScopeDigest?: boolean;
    requireActiveRun?: boolean;
  } = {},
): McpApprovalValidationResult {
  if (
    approval.tool_name !== "mcp_call" ||
    approval.tool_task_id === null ||
    !Number.isFinite(approval.tool_task_id) ||
    !nonEmpty(approval.tool_call_id) ||
    !Number.isFinite(approval.expires_at)
  ) {
    return { ok: false, reason: "MCP 审批授权快照不完整，请重新发起审批" };
  }
  if (context.now !== undefined && approval.expires_at <= context.now) {
    return { ok: false, reason: "审批已超过 48 小时有效期，未执行高风险操作。" };
  }
  const payload = parseApprovalJson<Record<string, unknown>>(approval.params_json, {});
  const serverId = nonEmpty(payload.server_id) ? payload.server_id.trim() : null;
  const toolName = nonEmpty(payload.tool_name) ? payload.tool_name.trim() : null;
  if (!serverId || !toolName) {
    return { ok: false, reason: "MCP 审批缺少目标服务或工具绑定" };
  }
  if (
    (context.requireScopeDigest ?? true) &&
    !isValidScopeDigest(payload[APPROVAL_SCOPE_DIGEST_KEY])
  ) {
    return { ok: false, reason: "MCP 审批缺少完整参数授权摘要，请重新发起审批" };
  }
  if (
    context.sessionId !== undefined &&
    approval.session_id !== undefined &&
    context.sessionId !== approval.session_id
  ) {
    return { ok: false, reason: "MCP 审批会话与当前执行上下文不一致" };
  }
  if (context.taskId !== undefined && context.taskId !== approval.task_id) {
    return { ok: false, reason: "MCP 审批关联的任务与当前执行上下文不一致" };
  }
  if (context.runId !== undefined && context.runId !== approval.run_id) {
    return { ok: false, reason: "MCP 审批关联的运行与当前执行上下文不一致" };
  }
  if (context.toolTaskId !== undefined && context.toolTaskId !== approval.tool_task_id) {
    return { ok: false, reason: "MCP 审批工具任务标识与当前执行上下文不一致" };
  }
  if (context.toolName !== undefined && context.toolName !== approval.tool_name) {
    return { ok: false, reason: "审批工具与当前执行工具不一致" };
  }
  if (context.toolCallId !== undefined && context.toolCallId !== approval.tool_call_id) {
    return { ok: false, reason: "MCP 审批工具调用标识与当前请求不一致" };
  }
  if (context.serverId !== undefined && context.serverId.trim() !== serverId) {
    return { ok: false, reason: "MCP 目标服务与审批授权不一致" };
  }
  if (context.mcpToolName !== undefined && context.mcpToolName.trim() !== toolName) {
    return { ok: false, reason: "MCP 目标工具与审批授权不一致" };
  }
  if (approval.run_id !== null && context.boundRun !== undefined) {
    const runError = checkBoundRun(approval, context.boundRun, {
      requireActiveRun: context.requireActiveRun,
    });
    if (runError) return { ok: false, reason: runError };
  } else if (context.boundRun === null && approval.run_id !== null) {
    return { ok: false, reason: "审批关联的任务运行不存在" };
  }
  return { ok: true, serverId, toolName };
}

export async function matchesApprovedMcpArguments(
  paramsJson: string,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<boolean> {
  const payload = parseApprovalJson<Record<string, unknown>>(paramsJson, {});
  const approvedServerId = nonEmpty(payload.server_id) ? payload.server_id.trim() : null;
  const approvedToolName = nonEmpty(payload.tool_name) ? payload.tool_name.trim() : null;
  if (!approvedServerId || !approvedToolName) return false;
  if (serverId.trim() !== approvedServerId || toolName.trim() !== approvedToolName) return false;
  const storedDigest = payload[APPROVAL_SCOPE_DIGEST_KEY];
  if (!isValidScopeDigest(storedDigest)) return false;
  const actualDigest = await computeApprovalScopeDigest(
    normalizeMcpApprovalScope(approvedServerId, approvedToolName, args),
  );
  return constantTimeEqual(actualDigest, storedDigest);
}

/**
 * 校验实际发往外部 MCP 服务的参数：若主人通过 edited_params_json 显式修改了 arguments_json，
 * 则以编辑后规范化的 JSON 参数为权威范围，否则严格比对原审批的 _scope_digest。
 */
export async function matchesApprovedMcpExecution(
  approval: Pick<ApprovalSnapshot, "params_json" | "edited_params_json">,
  serverId: string,
  toolName: string,
  actualArgs: Record<string, unknown>,
): Promise<boolean> {
  const payload = parseApprovalJson<Record<string, unknown>>(approval.params_json, {});
  const approvedServerId = nonEmpty(payload.server_id) ? payload.server_id.trim() : null;
  const approvedToolName = nonEmpty(payload.tool_name) ? payload.tool_name.trim() : null;
  if (!approvedServerId || !approvedToolName) return false;
  if (serverId.trim() !== approvedServerId || toolName.trim() !== approvedToolName) return false;

  const storedDigest = payload[APPROVAL_SCOPE_DIGEST_KEY];
  if (!isValidScopeDigest(storedDigest)) return false;

  const edited = parseApprovalJson<Record<string, unknown> | null>(
    approval.edited_params_json,
    null,
  );
  if (edited && typeof edited.arguments_json === "string") {
    let editedArgs: Record<string, unknown>;
    try {
      editedArgs = readMcpArgumentsObject(edited.arguments_json);
    } catch {
      return false;
    }
    const editedDigest = await computeApprovalScopeDigest(
      normalizeMcpApprovalScope(approvedServerId, approvedToolName, editedArgs),
    );
    const actualDigest = await computeApprovalScopeDigest(
      normalizeMcpApprovalScope(approvedServerId, approvedToolName, actualArgs),
    );
    return constantTimeEqual(actualDigest, editedDigest);
  }

  return matchesApprovedMcpArguments(approval.params_json, serverId, toolName, actualArgs);
}
