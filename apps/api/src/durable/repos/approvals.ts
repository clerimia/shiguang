import type { SqliteExecutor } from "../sqlite";

export interface ApprovalExecutionResult {
  ok: boolean;
  detail: string;
  to: string;
  subject: string;
  body: string;
  sent_at: number;
}

export interface ApprovalRow {
  id: string;
  session_id: string;
  workflow_id: string | null;
  tool_task_id: number | null;
  tool_name: string;
  tool_call_id: string;
  params_json: string;
  edited_params_json: string | null;
  execution_result_json: string | null;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: number;
  created_at: number;
  resolved_at: number | null;
}

export const createApprovalIfAbsent = async (
  db: SqliteExecutor,
  input: {
    id: string;
    sessionId: string;
    toolTaskId: number | null;
    toolName: string;
    toolCallId: string;
    params: Record<string, string>;
    expiresAt: number;
  },
  now: number,
): Promise<boolean> => {
  const inserted = await db.runCounted(
    `INSERT OR IGNORE INTO approvals
      (id, session_id, workflow_id, tool_task_id, tool_name, tool_call_id, params_json,
       edited_params_json, execution_result_json, status, expires_at, created_at, resolved_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, NULL)`,
    input.id,
    input.sessionId,
    input.toolTaskId,
    input.toolName,
    input.toolCallId,
    JSON.stringify(input.params),
    input.expiresAt,
    now,
  );
  return inserted > 0;
};

export const getApprovalRow = async (
  db: SqliteExecutor,
  id: string,
): Promise<ApprovalRow | null> =>
  (await db.get<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, id)) ?? null;

export const resolveApprovalRow = async (
  db: SqliteExecutor,
  id: string,
  status: "approved" | "rejected" | "expired",
  now: number,
  editedParams?: Record<string, string> | null,
): Promise<void> => {
  await db.run(
    `UPDATE approvals
        SET status = ?,
            edited_params_json = COALESCE(?, edited_params_json),
            resolved_at = ?
      WHERE id = ? AND status = 'pending'`,
    status,
    editedParams ? JSON.stringify(editedParams) : null,
    now,
    id,
  );
};

export const recordApprovalExecution = async (
  db: SqliteExecutor,
  id: string,
  result: ApprovalExecutionResult,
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
    `SELECT * FROM approvals WHERE session_id = ? AND status = 'pending'`,
    sessionId,
  );

export interface ApprovalSummaryRow {
  id: string;
  session_id: string;
  session_kind: string | null;
  tool_name: string;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: number;
  created_at: number;
}

export const listPendingApprovals = async (
  db: SqliteExecutor,
  limit = 20,
): Promise<ApprovalSummaryRow[]> =>
  db.all<ApprovalSummaryRow>(
    `SELECT a.id, a.session_id, s.kind AS session_kind, a.tool_name, a.status,
            a.expires_at, a.created_at
       FROM approvals a
       LEFT JOIN sessions s ON s.id = a.session_id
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

export const expireApprovals = async (
  db: SqliteExecutor,
  now: number,
): Promise<ApprovalRow[]> => {
  const rows = await db.all<ApprovalRow>(
    `SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= ?`,
    now,
  );
  for (const row of rows) {
    await db.run(
      `UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ?`,
      now,
      row.id,
    );
  }
  return rows;
};
