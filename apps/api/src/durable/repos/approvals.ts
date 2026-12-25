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

const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export const mapApproval = (row: ApprovalRow): Approval => ({
  id: row.id,
  session_id: row.session_id,
  task_id: row.task_id,
  run_id: row.run_id,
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
  const inserted = await db.runCounted(
    `INSERT OR IGNORE INTO approvals
      (id, session_id, task_id, run_id, tool_task_id, tool_name, tool_call_id,
       action_summary, risk_level, params_json, editable_fields_json,
       edited_params_json, execution_result_json, status, expires_at, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, NULL)`,
    input.id,
    input.sessionId,
    input.taskId ?? null,
    input.runId ?? null,
    input.toolTaskId,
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
    : await db.all<ApprovalRow>(
        `SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?`,
        limit,
      );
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
) => db.transaction(async (tx) => {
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
