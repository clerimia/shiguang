import type { Approval, EditableField, RiskLevel } from "@shiguang/shared";
import { toIso } from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";
import { updateApprovalPart } from "./outbox";

export interface ApprovalRow {
  id: string;
  session_id: string;
  task_id: string | null;
  run_id: string | null;
  tool_task_id: number | null;
  authorized_machine_id: string | null;
  tool_name: string;
  tool_call_id: string;
  action_summary: string;
  risk_level: RiskLevel;
  params_json: string;
  editable_fields_json: string;
  edited_params_json: string | null;
  execution_result_json: string | null;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: number;
  created_at: number;
  resolved_at: number | null;
}

const MACHINE_APPROVAL_TOOLS = new Set(["machine_exec", "machine_write", "machine_browser"]);

export const isMachineApprovalTool = (toolName: string): boolean =>
  MACHINE_APPROVAL_TOOLS.has(toolName);

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const readPayloadNodeId = (params: Record<string, unknown>): string | null =>
  nonEmpty(params.node_id) ? params.node_id.trim() : null;

const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export function validateMachineApprovalSnapshot(
  approval: Pick<
    ApprovalRow,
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
    toolName?: string;
    toolCallId?: string;
    machineId?: string | null;
    boundRun?: { task_id: string; authorized_machine_id: string | null } | null;
  } = {},
): { ok: true; machineId: string } | { ok: false; reason: string } {
  if (
    !nonEmpty(approval.task_id) ||
    !nonEmpty(approval.run_id) ||
    approval.tool_task_id === null ||
    !nonEmpty(approval.tool_call_id) ||
    !Number.isFinite(approval.expires_at)
  ) {
    return { ok: false, reason: "审批授权快照不完整，请重新发起审批" };
  }
  if (!nonEmpty(approval.authorized_machine_id)) {
    return { ok: false, reason: "审批缺少必需的设备授权绑定，请重新发起审批" };
  }
  const machineId = approval.authorized_machine_id.trim();
  const payload = parseJson<Record<string, unknown>>(approval.params_json, {});
  const payloadNodeId = readPayloadNodeId(payload);
  if (!payloadNodeId || payloadNodeId !== machineId) {
    return { ok: false, reason: "审批参数目标设备与授权绑定不一致" };
  }
  if (context.boundRun !== undefined) {
    if (!context.boundRun) {
      return { ok: false, reason: "审批关联的任务运行不存在" };
    }
    if (context.boundRun.task_id !== approval.task_id) {
      return { ok: false, reason: "审批关联的任务与运行上下文不一致" };
    }
    if (context.boundRun.authorized_machine_id !== machineId) {
      return { ok: false, reason: "审批目标设备与任务运行绑定设备不一致" };
    }
  }
  if (context.taskId !== undefined && context.taskId !== approval.task_id) {
    return { ok: false, reason: "审批关联的任务与当前执行上下文不一致" };
  }
  if (context.runId !== undefined && context.runId !== approval.run_id) {
    return { ok: false, reason: "审批关联的运行与当前执行上下文不一致" };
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

export function matchesApprovedMachineArguments(
  toolName: string,
  paramsJson: string,
  args: Record<string, unknown>,
): boolean {
  const approved = parseJson<Record<string, unknown>>(paramsJson, {});
  const approvedNodeId = readPayloadNodeId(approved);
  if (!approvedNodeId) return false;
  if (args.node_id !== undefined && args.node_id !== approvedNodeId) return false;
  if (toolName === "machine_exec") {
    return (
      typeof approved.command === "string" &&
      args.command === approved.command &&
      String(args.cwd ?? ".") === String(approved.cwd ?? ".")
    );
  }
  if (toolName === "machine_write") {
    return typeof approved.path === "string" && args.path === approved.path;
  }
  if (toolName === "machine_browser") {
    return (
      typeof approved.action === "string" &&
      args.action === approved.action &&
      (args.spaceId ?? 1) === (approved.spaceId ?? 1)
    );
  }
  return false;
}

export const mapApproval = (row: ApprovalRow): Approval => ({
  id: row.id,
  session_id: row.session_id,
  task_id: row.task_id,
  run_id: row.run_id,
  authorized_machine_id: row.authorized_machine_id,
  tool_name: row.tool_name,
  tool_call_id: row.tool_call_id,
  action_summary: row.action_summary,
  risk_level: row.risk_level,
  payload: parseJson<Record<string, unknown>>(row.params_json, {}),
  editable_fields: parseJson<EditableField[]>(row.editable_fields_json, []),
  edited_params: parseJson<Record<string, string> | null>(row.edited_params_json, null),
  execution_result: parseJson<Record<string, unknown> | null>(row.execution_result_json, null),
  status: row.status,
  expires_at: toIso(row.expires_at)!,
  created_at: toIso(row.created_at)!,
  resolved_at: toIso(row.resolved_at),
});

export const createApprovalIfAbsent = async (
  db: SqliteExecutor,
  input: {
    id: string;
    sessionId: string;
    taskId?: string | null;
    runId?: string | null;
    toolTaskId: number | null;
    authorizedMachineId?: string | null;
    toolName: string;
    toolCallId: string;
    actionSummary: string;
    riskLevel: RiskLevel;
    params: Record<string, unknown>;
    editableFields?: EditableField[];
    expiresAt: number;
  },
  now: number,
): Promise<boolean> => {
  const authorizedMachineId = nonEmpty(input.authorizedMachineId)
    ? input.authorizedMachineId.trim()
    : null;
  if (isMachineApprovalTool(input.toolName)) {
    const check = validateMachineApprovalSnapshot({
      task_id: input.taskId ?? null,
      run_id: input.runId ?? null,
      tool_task_id: input.toolTaskId,
      authorized_machine_id: authorizedMachineId,
      tool_name: input.toolName,
      tool_call_id: input.toolCallId,
      params_json: JSON.stringify(input.params),
      expires_at: input.expiresAt,
    });
    if (!check.ok) {
      throw new Error(check.reason);
    }
  }
  // 授权设备与审批快照必须在同一条原子 INSERT 中落库，防止中途失败留下未绑定但可见的孤立审批。
  const inserted = await db.runCounted(
    `INSERT OR IGNORE INTO approvals
      (id, session_id, task_id, run_id, tool_task_id, authorized_machine_id, tool_name, tool_call_id,
       action_summary, risk_level, params_json, editable_fields_json,
       edited_params_json, execution_result_json, status, expires_at, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, NULL)`,
    input.id,
    input.sessionId,
    input.taskId ?? null,
    input.runId ?? null,
    input.toolTaskId,
    authorizedMachineId,
    input.toolName,
    input.toolCallId,
    input.actionSummary,
    input.riskLevel,
    JSON.stringify(input.params),
    JSON.stringify(input.editableFields ?? []),
    input.expiresAt,
    now,
  );
  return inserted > 0;
};

export const getApprovalRow = async (db: SqliteExecutor, id: string): Promise<ApprovalRow | null> =>
  (await db.get<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, id)) ?? null;

export const listApprovals = async (
  db: SqliteExecutor,
  status?: Approval["status"],
  limit = 50,
): Promise<Approval[]> => {
  const rows = status
    ? await db.all<ApprovalRow>(
        `SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?`,
        status,
        limit,
      )
    : await db.all<ApprovalRow>(`SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?`, limit);
  return rows.map(mapApproval);
};

export type ApprovalDecision = Exclude<ApprovalRow["status"], "pending">;

/** Only the first decision wins, including when a resumed hook races its signal sender. */
export const settleApproval = (
  db: SqliteDatabase,
  id: string,
  status: ApprovalDecision,
  now: number,
  editedParams?: Record<string, string>,
) =>
  db.transaction(async (tx) => {
    const changed = await tx.runCounted(
      `UPDATE approvals SET status = ?, edited_params_json = ?, resolved_at = ?
      WHERE id = ? AND status = 'pending'`,
      status,
      editedParams ? JSON.stringify(editedParams) : null,
      now,
      id,
    );
    if (changed) await updateApprovalPart(tx, id, status);
    return { changed: changed > 0, approval: await getApprovalRow(tx, id) };
  });

export const recordApprovalExecution = async (
  db: SqliteExecutor,
  id: string,
  result: Record<string, unknown>,
): Promise<void> => {
  await db.run(
    `UPDATE approvals SET execution_result_json = ? WHERE id = ?`,
    JSON.stringify(result),
    id,
  );
};

export const listPendingApprovalsForSession = async (
  db: SqliteExecutor,
  sessionId: string,
): Promise<ApprovalRow[]> =>
  db.all<ApprovalRow>(
    `SELECT * FROM approvals WHERE (session_id = ? OR task_id = ? OR run_id = ?) AND status = 'pending'`,
    sessionId,
    sessionId,
    sessionId,
  );

export interface ApprovalSummaryRow {
  id: string;
  session_id: string;
  session_kind: string | null;
  task_id: string | null;
  tool_name: string;
  action_summary: string;
  risk_level: RiskLevel;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: number;
  created_at: number;
}

export const listPendingApprovals = async (
  db: SqliteExecutor,
  limit = 20,
): Promise<ApprovalSummaryRow[]> =>
  db.all<ApprovalSummaryRow>(
    `SELECT a.id, a.session_id, r.session_kind AS session_kind, a.task_id, a.tool_name,
            a.action_summary, a.risk_level, a.status, a.expires_at, a.created_at
       FROM approvals a
       LEFT JOIN task_runs r ON r.id = a.run_id
      WHERE a.status = 'pending'
      ORDER BY a.created_at DESC
      LIMIT ?`,
    limit,
  );

export const countPendingApprovals = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM approvals WHERE status = 'pending'`,
  );
  return Number(row?.count ?? 0);
};

export const nextPendingApprovalExpiryAt = async (db: SqliteExecutor): Promise<number | null> => {
  const row = await db.get<{ next: number | null }>(
    `SELECT MIN(expires_at) AS next FROM approvals WHERE status = 'pending'`,
  );
  return row?.next ?? null;
};

export const dueApprovals = (db: SqliteExecutor, now: number) =>
  db.all<{ id: string }>(
    `SELECT id FROM approvals WHERE status = 'pending' AND expires_at <= ?`,
    now,
  );
