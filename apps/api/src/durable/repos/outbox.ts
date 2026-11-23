import type { OutboxCard, RenderType } from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";

interface OutboxRow extends Record<string, SqlStorageValue> {
  id: string;
  target_channel: string;
  render_type: RenderType;
  payload_json: string;
  dispatch_status: "pending" | "sent";
  created_at: number;
}

const mapCard = (row: OutboxRow): OutboxCard => {
  const base = {
    id: row.id,
    target_channel: row.target_channel,
    dispatch_status: row.dispatch_status,
    created_at: toIso(row.created_at)!,
  };
  const payload = JSON.parse(row.payload_json) as unknown;
  return { ...base, render_type: row.render_type, payload } as OutboxCard;
};

export const appendOutbox = (
  sql: SqlStorage,
  input: { targetChannel: string; renderType: RenderType; payload: unknown },
  now: number,
): OutboxCard => {
  const id = newId("out");
  sql.exec(
    `INSERT INTO outbox (id, target_channel, render_type, payload_json, dispatch_status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`,
    id,
    input.targetChannel,
    input.renderType,
    JSON.stringify(input.payload),
    now,
  );
  return mapCard({
    id,
    target_channel: input.targetChannel,
    render_type: input.renderType,
    payload_json: JSON.stringify(input.payload),
    dispatch_status: "pending",
    created_at: now,
  });
};

export const listOutbox = (
  sql: SqlStorage,
  channel: string,
  beforeMs: number | null,
  limit: number,
): OutboxCard[] => {
  const rows = beforeMs
    ? sql
        .exec<OutboxRow>(
          `SELECT * FROM outbox WHERE target_channel = ? AND created_at < ?
            ORDER BY created_at DESC LIMIT ?`,
          channel,
          beforeMs,
          limit,
        )
        .toArray()
    : sql
        .exec<OutboxRow>(
          `SELECT * FROM outbox WHERE target_channel = ?
            ORDER BY created_at DESC LIMIT ?`,
          channel,
          limit,
        )
        .toArray();
  return rows.reverse().map(mapCard);
};

export const listRecentOutbox = (sql: SqlStorage, limit = 20): OutboxCard[] =>
  sql
    .exec<OutboxRow>(`SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?`, limit)
    .toArray()
    .map(mapCard);

export const countPendingOutbox = (sql: SqlStorage): number =>
  Number(
    sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM outbox WHERE dispatch_status = 'pending'`,
      )
      .toArray()[0]?.count ?? 0,
  );

export const markOutboxSent = (sql: SqlStorage, ids: string[]): void => {
  for (const id of ids) {
    sql.exec(`UPDATE outbox SET dispatch_status = 'sent' WHERE id = ?`, id);
  }
};

export const updateApprovalCard = (
  sql: SqlStorage,
  approvalId: string,
  status: "approved" | "rejected" | "expired",
): void => {
  const rows = sql
    .exec<OutboxRow>(`SELECT * FROM outbox WHERE render_type = 'defer_approval_form'`)
    .toArray();
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as { approval_id?: string; status?: string };
    if (payload.approval_id !== approvalId) continue;
    payload.status = status;
    sql.exec(`UPDATE outbox SET payload_json = ? WHERE id = ?`, JSON.stringify(payload), row.id);
  }
};

export const findOutboxById = (sql: SqlStorage, id: string): OutboxCard | null => {
  const row = sql.exec<OutboxRow>(`SELECT * FROM outbox WHERE id = ?`, id).toArray()[0];
  return row ? mapCard(row) : null;
};
