import type { InboxEvent } from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";

export interface InboxRow extends Record<string, SqlStorageValue> {
  id: string;
  idempotency_key: string;
  target_session_id: string;
  event_type: string;
  payload_json: string;
  status: "pending" | "processing" | "done" | "dropped" | "failed";
  attempts: number;
  available_at: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

const mapInbox = (row: InboxRow): InboxEvent => ({
  id: row.id,
  target_session_id: row.target_session_id,
  event_type: row.event_type,
  status: row.status,
  attempts: row.attempts,
  payload: (() => {
    try {
      return JSON.parse(row.payload_json) as unknown;
    } catch {
      return null;
    }
  })(),
  created_at: toIso(row.created_at)!,
});

export const enqueueEvent = (
  sql: SqlStorage,
  input: {
    idempotencyKey: string;
    targetSessionId: string;
    eventType: string;
    payload: unknown;
    availableAt?: number;
  },
  now: number,
): { inserted: boolean; id: string } => {
  const existing = sql
    .exec<{ id: string }>(
      `SELECT id FROM event_inbox WHERE idempotency_key = ?`,
      input.idempotencyKey,
    )
    .toArray()[0];
  if (existing) return { inserted: false, id: existing.id };
  const id = newId("evt");
  sql.exec(
    `INSERT INTO event_inbox
      (id, idempotency_key, target_session_id, event_type, payload_json, status, attempts, available_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    id,
    input.idempotencyKey,
    input.targetSessionId,
    input.eventType,
    JSON.stringify(input.payload),
    input.availableAt ?? now,
    now,
    now,
  );
  return { inserted: true, id };
};

export const takePendingEvents = (
  sql: SqlStorage,
  sessionId: string,
  now: number,
  limit = 40,
): InboxRow[] => {
  const rows = sql
    .exec<InboxRow>(
      `SELECT * FROM event_inbox
        WHERE target_session_id = ? AND status = 'pending' AND available_at <= ?
        ORDER BY created_at ASC LIMIT ?`,
      sessionId,
      now,
      limit,
    )
    .toArray();
  if (rows.length === 0) return [];
  for (const row of rows) {
    sql.exec(
      `UPDATE event_inbox SET status = 'processing', attempts = attempts + 1, updated_at = ? WHERE id = ?`,
      now,
      row.id,
    );
    row.status = "processing";
  }
  return rows;
};

export const markEventsDone = (sql: SqlStorage, ids: string[], now: number): void => {
  for (const id of ids) {
    sql.exec(`UPDATE event_inbox SET status = 'done', updated_at = ? WHERE id = ?`, now, id);
  }
};

export const markEventsFailed = (
  sql: SqlStorage,
  ids: string[],
  error: string,
  now: number,
): void => {
  for (const id of ids) {
    sql.exec(
      `UPDATE event_inbox SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`,
      error.slice(0, 500),
      now,
      id,
    );
  }
};

export const dropPendingEvents = (sql: SqlStorage, sessionId: string, now: number): void => {
  sql.exec(
    `UPDATE event_inbox SET status = 'dropped', updated_at = ?
      WHERE target_session_id = ? AND status IN ('pending','processing')`,
    now,
    sessionId,
  );
};

export const resetStuckEvents = (sql: SqlStorage, olderThanMs: number, now: number): void => {
  sql.exec(
    `UPDATE event_inbox SET status = 'pending', updated_at = ?
      WHERE status = 'processing' AND updated_at < ?`,
    now,
    olderThanMs,
  );
};

export const listRecentEvents = (sql: SqlStorage, limit = 20): InboxEvent[] =>
  sql
    .exec<InboxRow>(`SELECT * FROM event_inbox ORDER BY created_at DESC LIMIT ?`, limit)
    .toArray()
    .map(mapInbox);

export const countPendingEvents = (sql: SqlStorage): number =>
  Number(
    sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM event_inbox WHERE status = 'pending'`)
      .toArray()[0]?.count ?? 0,
  );

export const nextPendingEventAt = (sql: SqlStorage): number | null => {
  const row = sql
    .exec<{ next: number | null }>(
      `SELECT MIN(available_at) AS next FROM event_inbox WHERE status = 'pending'`,
    )
    .toArray()[0];
  return row?.next ?? null;
};
