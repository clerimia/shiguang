import { newId } from "@shiguang/shared";

export interface ApprovalRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string;
  workflow_id: string | null;
  tool_name: string;
  tool_call_id: string;
  params_json: string;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: number;
  created_at: number;
  resolved_at: number | null;
}

export const createApproval = (
  sql: SqlStorage,
  input: {
    sessionId: string;
    workflowId?: string | null;
    toolName: string;
    toolCallId: string;
    params: Record<string, string>;
    expiresAt: number;
  },
  now: number,
): string => {
  const id = newId("approval");
  sql.exec(
    `INSERT INTO approvals
      (id, session_id, workflow_id, tool_name, tool_call_id, params_json, status, expires_at, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
    id,
    input.sessionId,
    input.workflowId ?? null,
    input.toolName,
    input.toolCallId,
    JSON.stringify(input.params),
    input.expiresAt,
    now,
  );
  return id;
};

export const getApprovalRow = (sql: SqlStorage, id: string): ApprovalRow | null =>
  sql.exec<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, id).toArray()[0] ?? null;

export const resolveApprovalRow = (
  sql: SqlStorage,
  id: string,
  status: "approved" | "rejected",
  now: number,
): void => {
  sql.exec(
    `UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`,
    status,
    now,
    id,
  );
};

export interface ApprovalSummaryRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string;
  session_kind: string | null;
  tool_name: string;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: number;
  created_at: number;
}

export const listPendingApprovals = (sql: SqlStorage, limit = 20): ApprovalSummaryRow[] =>
  sql
    .exec<ApprovalSummaryRow>(
      `SELECT a.id, a.session_id, s.kind AS session_kind, a.tool_name, a.status,
              a.expires_at, a.created_at
         FROM approvals a
         LEFT JOIN sessions s ON s.id = a.session_id
        WHERE a.status = 'pending'
        ORDER BY a.created_at DESC
        LIMIT ?`,
      limit,
    )
    .toArray();

export const countPendingApprovals = (sql: SqlStorage): number =>
  sql
    .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM approvals WHERE status = 'pending'`)
    .toArray()[0]?.count ?? 0;

export const expireApprovals = (sql: SqlStorage, now: number): ApprovalRow[] => {
  const rows = sql
    .exec<ApprovalRow>(`SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= ?`, now)
    .toArray();
  for (const row of rows) {
    sql.exec(`UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ?`, now, row.id);
  }
  return rows;
};
