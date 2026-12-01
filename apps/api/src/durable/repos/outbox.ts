import type { MessageLineage, MessagePart, OutboxMessage } from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";

interface OutboxRow extends Record<string, SqlStorageValue> {
  id: string;
  target_channel: string;
  parts_json: string;
  turn_id: string;
  trigger_type: string;
  trigger_source: string;
  origin_message_id: string | null;
  is_final: number;
  notified: number;
  dispatch_status: "pending" | "sent";
  created_at: number;
}

const parseParts = (json: string): MessagePart[] => {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as MessagePart[]) : [];
  } catch {
    return [];
  }
};

const mapMessage = (row: OutboxRow): OutboxMessage => ({
  id: row.id,
  target_channel: row.target_channel,
  parts: parseParts(row.parts_json),
  lineage: {
    turn_id: row.turn_id,
    trigger_type: row.trigger_type as OutboxMessage["lineage"]["trigger_type"],
    trigger_source: row.trigger_source,
    origin_message_id: row.origin_message_id,
    is_final: row.is_final === 1,
  },
  notified: row.notified === 1,
  dispatch_status: row.dispatch_status,
  created_at: toIso(row.created_at)!,
});

export interface AppendMessageInput {
  targetChannel: string;
  parts: MessagePart[];
  lineage: MessageLineage;
  notified: boolean;
}

export const appendOutboxMessage = (
  sql: SqlStorage,
  input: AppendMessageInput,
  now: number,
): OutboxMessage => {
  const id = newId("msg_out");
  sql.exec(
    `INSERT INTO outbox
      (id, target_channel, parts_json, turn_id, trigger_type, trigger_source,
       origin_message_id, is_final, notified, dispatch_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    id,
    input.targetChannel,
    JSON.stringify(input.parts),
    input.lineage.turn_id,
    input.lineage.trigger_type,
    input.lineage.trigger_source,
    input.lineage.origin_message_id,
    input.lineage.is_final ? 1 : 0,
    input.notified ? 1 : 0,
    now,
  );
  return mapMessage({
    id,
    target_channel: input.targetChannel,
    parts_json: JSON.stringify(input.parts),
    turn_id: input.lineage.turn_id,
    trigger_type: input.lineage.trigger_type,
    trigger_source: input.lineage.trigger_source,
    origin_message_id: input.lineage.origin_message_id,
    is_final: input.lineage.is_final ? 1 : 0,
    notified: input.notified ? 1 : 0,
    dispatch_status: "pending",
    created_at: now,
  });
};

export const listOutbox = (
  sql: SqlStorage,
  channel: string,
  beforeMs: number | null,
  limit: number,
): OutboxMessage[] => {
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
  return rows.reverse().map(mapMessage);
};

/** The main conversation timeline: messages addressed to chat plus task results worth showing. */
export const listTimeline = (
  sql: SqlStorage,
  beforeMs: number | null,
  limit: number,
): OutboxMessage[] => {
  const rows = beforeMs
    ? sql
        .exec<OutboxRow>(
          `SELECT * FROM outbox WHERE notified = 1 AND created_at < ?
            ORDER BY created_at DESC LIMIT ?`,
          beforeMs,
          limit,
        )
        .toArray()
    : sql
        .exec<OutboxRow>(
          `SELECT * FROM outbox WHERE notified = 1
            ORDER BY created_at DESC LIMIT ?`,
          limit,
        )
        .toArray();
  return rows.reverse().map(mapMessage);
};

export const listRecentOutbox = (sql: SqlStorage, limit = 20): OutboxMessage[] =>
  sql
    .exec<OutboxRow>(`SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?`, limit)
    .toArray()
    .map(mapMessage);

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

export const updateApprovalPart = (
  sql: SqlStorage,
  approvalId: string,
  status: "approved" | "rejected" | "expired",
): void => {
  const rows = sql
    .exec<OutboxRow>(`SELECT * FROM outbox WHERE parts_json LIKE '%"approval_request"%'`)
    .toArray();
  for (const row of rows) {
    const parts = parseParts(row.parts_json);
    let changed = false;
    const updated = parts.map((part) => {
      if (part.type !== "approval_request" || part.approval_id !== approvalId) return part;
      changed = true;
      return { ...part, status };
    });
    if (!changed) continue;
    sql.exec(`UPDATE outbox SET parts_json = ? WHERE id = ?`, JSON.stringify(updated), row.id);
  }
};

export const findOutboxById = (sql: SqlStorage, id: string): OutboxMessage | null => {
  const row = sql.exec<OutboxRow>(`SELECT * FROM outbox WHERE id = ?`, id).toArray()[0];
  return row ? mapMessage(row) : null;
};
