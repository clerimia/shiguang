import type { Channel, ChannelEvent } from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import type { SqliteExecutor } from "../sqlite";

interface ChannelEventRow {
  id: string;
  channel: Channel;
  external_event_id: string;
  direction: "inbound" | "outbound";
  chat_id: string | null;
  sender_id: string | null;
  message_id: string | null;
  outbox_id: string | null;
  payload_json: string;
  status: "received" | "processed" | "sent" | "failed";
  error: string | null;
  created_at: number;
  updated_at: number;
}

const mapEvent = (row: ChannelEventRow): ChannelEvent => ({
  id: row.id,
  channel: row.channel,
  external_event_id: row.external_event_id,
  direction: row.direction,
  chat_id: row.chat_id,
  sender_id: row.sender_id,
  message_id: row.message_id,
  outbox_id: row.outbox_id,
  status: row.status,
  error: row.error,
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

export const STALE_INBOUND_CLAIM_MS = 30_000;

export const claimInboundChannelEvent = async (
  db: SqliteExecutor,
  input: {
    channel: Channel;
    externalEventId: string;
    chatId?: string | null;
    senderId?: string | null;
    messageId?: string | null;
    payload: unknown;
  },
  now: number,
  options?: { staleAfterMs?: number },
): Promise<{
  claimed: boolean;
  reclaimed: boolean;
  id: string;
  status: "received" | "processed" | "sent" | "failed";
}> => {
  const id = newId("chev");
  const inserted = await db.runCounted(
    `INSERT OR IGNORE INTO channel_events
      (id, channel, external_event_id, direction, chat_id, sender_id, message_id,
       outbox_id, payload_json, status, error, created_at, updated_at)
     VALUES (?, ?, ?, 'inbound', ?, ?, ?, NULL, ?, 'received', NULL, ?, ?)`,
    id,
    input.channel,
    input.externalEventId,
    input.chatId ?? null,
    input.senderId ?? null,
    input.messageId ?? null,
    JSON.stringify(input.payload ?? {}),
    now,
    now,
  );
  if (inserted > 0) {
    return { claimed: true, reclaimed: false, id, status: "received" };
  }

  const staleAfterMs = options?.staleAfterMs ?? STALE_INBOUND_CLAIM_MS;
  const staleBefore = now - staleAfterMs;
  const reclaimed = await db.runCounted(
    `UPDATE channel_events
        SET status = 'received', error = NULL, updated_at = ?
      WHERE channel = ? AND external_event_id = ? AND direction = 'inbound'
        AND (status = 'failed' OR (status = 'received' AND updated_at <= ?))`,
    now,
    input.channel,
    input.externalEventId,
    staleBefore,
  );

  const existing = await db.get<{
    id: string;
    status: "received" | "processed" | "sent" | "failed";
  }>(
    `SELECT id, status FROM channel_events
      WHERE channel = ? AND external_event_id = ? AND direction = 'inbound'`,
    input.channel,
    input.externalEventId,
  );

  if (reclaimed > 0) {
    return { claimed: true, reclaimed: true, id: existing?.id ?? id, status: "received" };
  }
  return {
    claimed: false,
    reclaimed: false,
    id: existing?.id ?? id,
    status: existing?.status ?? "received",
  };
};

export const updateChannelEventStatus = async (
  db: SqliteExecutor,
  id: string,
  status: "received" | "processed" | "sent" | "failed",
  error: string | null,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE channel_events SET status = ?, error = ?, updated_at = ? WHERE id = ?`,
    status,
    error,
    now,
    id,
  );
};

export const recordOutboundChannelEvent = async (
  db: SqliteExecutor,
  input: {
    channel: Channel;
    externalEventId: string;
    chatId: string | null;
    outboxId: string | null;
    status: "sent" | "failed";
    error?: string | null;
    payload?: unknown;
  },
  now: number,
): Promise<ChannelEvent> => {
  const id = newId("chev");
  await db.run(
    `INSERT INTO channel_events
      (id, channel, external_event_id, direction, chat_id, sender_id, message_id,
       outbox_id, payload_json, status, error, created_at, updated_at)
     VALUES (?, ?, ?, 'outbound', ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel, external_event_id, direction) DO UPDATE SET
       status = excluded.status,
       error = excluded.error,
       updated_at = excluded.updated_at`,
    id,
    input.channel,
    input.externalEventId,
    input.chatId,
    input.outboxId,
    JSON.stringify(input.payload ?? {}),
    input.status,
    input.error ?? null,
    now,
    now,
  );
  const row = (await db.get<ChannelEventRow>(
    `SELECT * FROM channel_events
      WHERE channel = ? AND external_event_id = ? AND direction = 'outbound'`,
    input.channel,
    input.externalEventId,
  ))!;
  return mapEvent(row);
};

export const getLastInboundChannelTarget = async (
  db: SqliteExecutor,
  channel: Channel,
): Promise<{ chat_id: string | null; sender_id: string | null } | null> => {
  const row = await db.get<{ chat_id: string | null; sender_id: string | null }>(
    `SELECT chat_id, sender_id FROM channel_events
      WHERE channel = ? AND direction = 'inbound' AND (chat_id IS NOT NULL OR sender_id IS NOT NULL)
      ORDER BY created_at DESC LIMIT 1`,
    channel,
  );
  return row ?? null;
};
