import type { Approval, EditableField, RiskLevel } from "@shiguang/shared";
import { editableFieldSchema, toIso } from "@shiguang/shared";
import {
  isMachineApprovalTool,
  validateApprovalEdit,
  parseApprovalJson,
  parseApprovalPlainObject,
  sanitizeApprovalPublicPayload,
  validateMachineApprovalSnapshot,
  type ApprovalDecision,
  type ApprovalStatus,
} from "../../lib/approval-policy";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";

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
  status: ApprovalStatus;
  expires_at: number;
  created_at: number;
  resolved_at: number | null;
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const parseEditableFields = (raw: string | null | undefined): EditableField[] => {
  const parsed = parseApprovalJson<unknown>(raw, []);
  const fields = editableFieldSchema.array().safeParse(parsed);
  return fields.success ? fields.data : [];
};

export const mapApproval = (row: ApprovalRow): Approval => {
  const editedResult = validateApprovalEdit(row.tool_name, row.edited_params_json);
  return {
    id: row.id,
    session_id: row.session_id,
    task_id: row.task_id,
    run_id: row.run_id,
    authorized_machine_id: row.authorized_machine_id,
    tool_name: row.tool_name,
    tool_call_id: row.tool_call_id,
    action_summary: row.action_summary,
    risk_level: row.risk_level,
    payload: sanitizeApprovalPublicPayload(
      row.tool_name,
      parseApprovalPlainObject(row.params_json) ?? {},
    ),
    editable_fields: parseEditableFields(row.editable_fields_json),
    edited_params: editedResult.status === "edited" ? editedResult.params : null,
    execution_result: parseApprovalPlainObject(row.execution_result_json),
    status: row.status,
    expires_at: toIso(row.expires_at)!,
    created_at: toIso(row.created_at)!,
    resolved_at: toIso(row.resolved_at),
  };
};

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

export type SyncApprovalPart = (
  tx: SqliteExecutor,
  id: string,
  status: ApprovalDecision,
) => Promise<void>;

// 信号发送方和恢复钩子可能同时结算。只有首次更新会同步卡片，失败时一起回滚。
export const settleApproval = (
  syncApprovalPart: SyncApprovalPart,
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
    if (changed) await syncApprovalPart(tx, id, status);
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
