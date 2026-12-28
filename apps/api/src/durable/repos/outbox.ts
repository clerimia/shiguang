import type {
  ArtifactRef,
  Channel,
  MessageLineage,
  MessagePart,
  OutboxMessage,
  OutboxTargetChannel,
  TaskStatus,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import type { SqliteExecutor } from "../sqlite";

interface OutboxRow {
  id: string;
  target_channel: string;
  channel: Channel;
  parts_json: string;
  turn_id: string;
  trigger_type: string;
  trigger_source: string;
  origin_message_id: string | null;
  is_final: number;
  notified: number;
  dispatch_status: "pending" | "sent";
  run_answer_id: string | null;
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
  target_channel: row.target_channel as OutboxTargetChannel,
  channel: row.channel === "feishu" ? "feishu" : "web",
  parts: parseParts(row.parts_json),
  lineage: {
    turn_id: row.turn_id,
    trigger_type: row.trigger_type as OutboxMessage["lineage"]["trigger_type"],
    trigger_source: row.trigger_source,
    origin_message_id: row.origin_message_id,
    source_channel: row.channel === "feishu" ? "feishu" : "web",
    is_final: row.is_final === 1,
  },
  notified: row.notified === 1,
  dispatch_status: row.dispatch_status,
  created_at: toIso(row.created_at)!,
});

export interface AppendMessageInput {
  targetChannel: string;
  channel?: Channel;
  parts: MessagePart[];
  lineage: MessageLineage;
  notified: boolean;
  runAnswerId?: string | null;
}

export const appendOutboxMessageIdempotent = async (
  db: SqliteExecutor,
  input: AppendMessageInput,
  now: number,
): Promise<{ message: OutboxMessage; inserted: boolean }> => {
  const id = newId("msg_out");
  const channel: Channel = input.channel ?? input.lineage.source_channel ?? "web";
  const partsJson = JSON.stringify(input.parts);
  const runAnswerId = input.runAnswerId ?? null;
  if (runAnswerId !== null) {
    const inserted = await db.runCounted(
      `INSERT OR IGNORE INTO outbox
        (id, target_channel, channel, parts_json, turn_id, trigger_type, trigger_source,
         origin_message_id, is_final, notified, dispatch_status, run_answer_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id,
      input.targetChannel,
      channel,
      partsJson,
      input.lineage.turn_id,
      input.lineage.trigger_type,
      input.lineage.trigger_source,
      input.lineage.origin_message_id,
      input.lineage.is_final ? 1 : 0,
      input.notified ? 1 : 0,
      runAnswerId,
      now,
    );
    if (inserted === 0) {
      const existing = await db.get<OutboxRow>(
        `SELECT * FROM outbox WHERE run_answer_id = ?`,
        runAnswerId,
      );
      if (existing) {
        return { message: mapMessage(existing), inserted: false };
      }
    }
  } else {
    await db.run(
      `INSERT INTO outbox
        (id, target_channel, channel, parts_json, turn_id, trigger_type, trigger_source,
         origin_message_id, is_final, notified, dispatch_status, run_answer_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
      id,
      input.targetChannel,
      channel,
      partsJson,
      input.lineage.turn_id,
      input.lineage.trigger_type,
      input.lineage.trigger_source,
      input.lineage.origin_message_id,
      input.lineage.is_final ? 1 : 0,
      input.notified ? 1 : 0,
      now,
    );
  }
  return {
    inserted: true,
    message: mapMessage({
      id,
      target_channel: input.targetChannel,
      channel,
      parts_json: partsJson,
      turn_id: input.lineage.turn_id,
      trigger_type: input.lineage.trigger_type,
      trigger_source: input.lineage.trigger_source,
      origin_message_id: input.lineage.origin_message_id,
      is_final: input.lineage.is_final ? 1 : 0,
      notified: input.notified ? 1 : 0,
      dispatch_status: "pending",
      run_answer_id: runAnswerId,
      created_at: now,
    }),
  };
};

export const appendOutboxMessage = async (
  db: SqliteExecutor,
  input: AppendMessageInput,
  now: number,
): Promise<OutboxMessage> => {
  const { message } = await appendOutboxMessageIdempotent(db, input, now);
  return message;
};

export const listOutbox = async (
  db: SqliteExecutor,
  targetChannel: string,
  beforeMs: number | null,
  limit: number,
): Promise<OutboxMessage[]> => {
  const rows = beforeMs
    ? await db.all<OutboxRow>(
        `SELECT * FROM outbox WHERE target_channel = ? AND created_at < ?
          ORDER BY created_at DESC LIMIT ?`,
        targetChannel,
        beforeMs,
        limit,
      )
    : await db.all<OutboxRow>(
        `SELECT * FROM outbox WHERE target_channel = ?
          ORDER BY created_at DESC LIMIT ?`,
        targetChannel,
        limit,
      );
  return rows.reverse().map(mapMessage);
};

/** Strictly isolated per channel timeline (`chat:web` / `chat:feishu`). */
export const listTimeline = async (
  db: SqliteExecutor,
  targetChannel: string,
  beforeMs: number | null,
  limit: number,
): Promise<OutboxMessage[]> => {
  const rows = beforeMs
    ? await db.all<OutboxRow>(
        `SELECT * FROM outbox
          WHERE notified = 1 AND target_channel = ? AND created_at < ?
          ORDER BY created_at DESC LIMIT ?`,
        targetChannel,
        beforeMs,
        limit,
      )
    : await db.all<OutboxRow>(
        `SELECT * FROM outbox
          WHERE notified = 1 AND target_channel = ?
          ORDER BY created_at DESC LIMIT ?`,
        targetChannel,
        limit,
      );
  return rows.reverse().map(mapMessage);
};

/** Strictly isolated per channel search (`chat:web` / `chat:feishu`). */
export const searchOutboxMessages = async (
  db: SqliteExecutor,
  targetChannel: string,
  query: string,
  limit = 20,
): Promise<Array<{ id: string; channel: Channel; text: string; created_at: string }>> => {
  const like = `%${query.replaceAll(/[%_\\]/g, "\\$&")}%`;
  const rows = await db.all<OutboxRow>(
    `SELECT * FROM outbox
      WHERE notified = 1 AND target_channel = ? AND parts_json LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC LIMIT ?`,
    targetChannel,
    like,
    limit,
  );
  return rows.map((row) => {
    const parts = parseParts(row.parts_json);
    const text = parts
      .map((part) => {
        if (part.type === "text") return part.text;
        if (part.type === "task_status") return `${part.title} ${part.summary}`;
        if (part.type === "artifact") return `${part.title} ${part.summary ?? ""}`;
        if (part.type === "approval_request") return `${part.tool_name} ${part.action_summary}`;
        if (part.type === "question") return part.text;
        return "";
      })
      .filter(Boolean)
      .join(" ");
    return {
      id: row.id,
      channel: row.channel === "feishu" ? "feishu" : "web",
      text,
      created_at: toIso(row.created_at)!,
    };
  });
};

export const listRecentOutbox = async (
  db: SqliteExecutor,
  limit = 20,
): Promise<OutboxMessage[]> => {
  const rows = await db.all<OutboxRow>(
    `SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?`,
    limit,
  );
  return rows.map(mapMessage);
};

export const countPendingOutbox = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM outbox WHERE dispatch_status = 'pending'`,
  );
  return Number(row?.count ?? 0);
};

export const markOutboxSent = async (db: SqliteExecutor, ids: string[]): Promise<void> => {
  for (const id of ids) {
    await db.run(`UPDATE outbox SET dispatch_status = 'sent' WHERE id = ?`, id);
  }
};

export const updateApprovalPart = async (
  db: SqliteExecutor,
  approvalId: string,
  status: "approved" | "rejected" | "expired",
): Promise<void> => {
  const rows = await db.all<OutboxRow>(
    `SELECT * FROM outbox WHERE parts_json LIKE '%"approval_request"%'`,
  );
  for (const row of rows) {
    const parts = parseParts(row.parts_json);
    let changed = false;
    const updated = parts.map((part) => {
      if (part.type !== "approval_request" || part.approval_id !== approvalId) return part;
      changed = true;
      return { ...part, status };
    });
    if (!changed) continue;
    await db.run(`UPDATE outbox SET parts_json = ? WHERE id = ?`, JSON.stringify(updated), row.id);
  }
};

export const updateBrowserHandoffPart = async (
  db: SqliteExecutor,
  handoffId: string,
  status: "released" | "cancelled" | "expired",
): Promise<void> => {
  const rows = await db.all<OutboxRow>(
    `SELECT * FROM outbox WHERE parts_json LIKE '%"browser_handoff"%'`,
  );
  for (const row of rows) {
    const parts = parseParts(row.parts_json);
    let changed = false;
    const updated = parts.map((part) => {
      if (part.type !== "browser_handoff" || part.handoff_id !== handoffId) return part;
      changed = true;
      return { ...part, status };
    });
    if (!changed) continue;
    await db.run(`UPDATE outbox SET parts_json = ? WHERE id = ?`, JSON.stringify(updated), row.id);
  }
};

export const updateTaskStatusParts = async (
  db: SqliteExecutor,
  taskId: string,
  status: TaskStatus,
  summary: string,
  artifactRef?: ArtifactRef | null,
): Promise<void> => {
  const rows = await db.all<{ id: string; parts_json: string }>(
    `SELECT id, parts_json FROM outbox WHERE parts_json LIKE '%"task_status"%'`,
  );
  for (const row of rows) {
    const parts = parseParts(row.parts_json);
    let changed = false;
    const updated = parts.map((part) => {
      if (part.type !== "task_status" || part.task_id !== taskId) return part;
      changed = true;
      return {
        ...part,
        status,
        summary,
        ...(artifactRef ? { artifact_ref: artifactRef } : {}),
      };
    });
    if (!changed) continue;
    await db.run(`UPDATE outbox SET parts_json = ? WHERE id = ?`, JSON.stringify(updated), row.id);
  }
};

export const findOutboxById = async (
  db: SqliteExecutor,
  id: string,
): Promise<OutboxMessage | null> => {
  const row = await db.get<OutboxRow>(`SELECT * FROM outbox WHERE id = ?`, id);
  return row ? mapMessage(row) : null;
};

/* ------------------------------------------------------------------ */
/* Persistent Outbound Delivery State (backed by channel_events)       */
/* ------------------------------------------------------------------ */

export type OutboundDeliveryStatus =
  "queued" | "delivered" | "retryable_failed" | "unknown_outcome";

export type OutboundReconcileAction = "confirm_delivered" | "retry" | "skip";

export interface OutboundDeliveryRecord {
  id: string;
  channel: Channel;
  outbox_id: string;
  target_id: string | null;
  delivery_status: OutboundDeliveryStatus;
  attempt_count: number;
  next_retry_at: number | null;
  supports_dedupe: boolean;
  dedupe_key: string | null;
  last_http_status: number | null;
  last_error_code: string | null;
  last_error: string | null;
  external_message_id: string | null;
  reconciled_at: number | null;
  reconcile_note: string | null;
  created_at: number;
  updated_at: number;
}

interface OutboundEventRow {
  id: string;
  channel: Channel;
  external_event_id: string;
  chat_id: string | null;
  outbox_id: string | null;
  payload_json: string;
  status: "received" | "processed" | "sent" | "failed";
  error: string | null;
  created_at: number;
  updated_at: number;
}

interface OutboundPayloadState {
  delivery_status?: OutboundDeliveryStatus;
  attempt_count?: number;
  next_retry_at?: number | null;
  supports_dedupe?: boolean;
  dedupe_key?: string | null;
  last_http_status?: number | null;
  last_error_code?: string | null;
  external_message_id?: string | null;
  messageId?: string | null;
  reconciled_at?: number | null;
  reconcile_note?: string | null;
}

const mapChannelEventStatus = (status: OutboundDeliveryStatus): "received" | "sent" | "failed" => {
  if (status === "delivered") return "sent";
  if (status === "queued") return "received";
  return "failed";
};

const parseOutboundPayload = (json: string): OutboundPayloadState => {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as OutboundPayloadState)
      : {};
  } catch {
    return {};
  }
};

const inferDeliveryStatus = (
  row: OutboundEventRow,
  payload: OutboundPayloadState,
): OutboundDeliveryStatus => {
  if (
    payload.delivery_status === "queued" ||
    payload.delivery_status === "delivered" ||
    payload.delivery_status === "retryable_failed" ||
    payload.delivery_status === "unknown_outcome"
  ) {
    return payload.delivery_status;
  }
  if (row.status === "sent") return "delivered";
  if (row.status === "received") return "queued";
  return "unknown_outcome";
};

const mapOutboundDelivery = (row: OutboundEventRow): OutboundDeliveryRecord => {
  const payload = parseOutboundPayload(row.payload_json);
  const deliveryStatus = inferDeliveryStatus(row, payload);
  return {
    id: row.id,
    channel: row.channel === "feishu" ? "feishu" : "web",
    outbox_id: row.outbox_id ?? row.external_event_id,
    target_id: row.chat_id,
    delivery_status: deliveryStatus,
    attempt_count:
      typeof payload.attempt_count === "number" && Number.isFinite(payload.attempt_count)
        ? payload.attempt_count
        : 0,
    next_retry_at:
      typeof payload.next_retry_at === "number" && Number.isFinite(payload.next_retry_at)
        ? payload.next_retry_at
        : null,
    supports_dedupe: Boolean(payload.supports_dedupe),
    dedupe_key: typeof payload.dedupe_key === "string" ? payload.dedupe_key : null,
    last_http_status:
      typeof payload.last_http_status === "number" && Number.isFinite(payload.last_http_status)
        ? payload.last_http_status
        : null,
    last_error_code: typeof payload.last_error_code === "string" ? payload.last_error_code : null,
    last_error: row.error,
    external_message_id:
      typeof payload.external_message_id === "string"
        ? payload.external_message_id
        : typeof payload.messageId === "string"
          ? payload.messageId
          : null,
    reconciled_at:
      typeof payload.reconciled_at === "number" && Number.isFinite(payload.reconciled_at)
        ? payload.reconciled_at
        : null,
    reconcile_note: typeof payload.reconcile_note === "string" ? payload.reconcile_note : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
};

export interface UpsertOutboundDeliveryInput {
  channel: Channel;
  outboxId: string;
  targetId: string | null;
  deliveryStatus: OutboundDeliveryStatus;
  attemptCount: number;
  nextRetryAt: number | null;
  supportsDedupe: boolean;
  dedupeKey: string | null;
  lastHttpStatus?: number | null;
  lastErrorCode?: string | null;
  lastError?: string | null;
  externalMessageId?: string | null;
  reconciledAt?: number | null;
  reconcileNote?: string | null;
}

export const upsertOutboundDeliveryState = async (
  db: SqliteExecutor,
  input: UpsertOutboundDeliveryInput,
  now: number,
): Promise<OutboundDeliveryRecord> => {
  const id = newId("chev");
  const sqlStatus = mapChannelEventStatus(input.deliveryStatus);
  const payload: OutboundPayloadState = {
    delivery_status: input.deliveryStatus,
    attempt_count: input.attemptCount,
    next_retry_at: input.nextRetryAt,
    supports_dedupe: input.supportsDedupe,
    dedupe_key: input.dedupeKey,
    last_http_status: input.lastHttpStatus ?? null,
    last_error_code: input.lastErrorCode ?? null,
    external_message_id: input.externalMessageId ?? null,
    reconciled_at: input.reconciledAt ?? null,
    reconcile_note: input.reconcileNote ?? null,
  };
  await db.run(
    `INSERT INTO channel_events
      (id, channel, external_event_id, direction, chat_id, sender_id, message_id,
       outbox_id, payload_json, status, error, created_at, updated_at)
     VALUES (?, ?, ?, 'outbound', ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel, external_event_id, direction) DO UPDATE SET
       chat_id = COALESCE(excluded.chat_id, channel_events.chat_id),
       outbox_id = COALESCE(excluded.outbox_id, channel_events.outbox_id),
       payload_json = excluded.payload_json,
       status = excluded.status,
       error = excluded.error,
       updated_at = excluded.updated_at`,
    id,
    input.channel,
    input.outboxId,
    input.targetId,
    input.outboxId,
    JSON.stringify(payload),
    sqlStatus,
    input.lastError ?? null,
    now,
    now,
  );
  const row = (await db.get<OutboundEventRow>(
    `SELECT * FROM channel_events
      WHERE channel = ? AND external_event_id = ? AND direction = 'outbound'`,
    input.channel,
    input.outboxId,
  ))!;
  return mapOutboundDelivery(row);
};

export const getOutboundDelivery = async (
  db: SqliteExecutor,
  channel: Channel,
  outboxId: string,
): Promise<OutboundDeliveryRecord | null> => {
  const row = await db.get<OutboundEventRow>(
    `SELECT * FROM channel_events
      WHERE channel = ? AND external_event_id = ? AND direction = 'outbound'`,
    channel,
    outboxId,
  );
  return row ? mapOutboundDelivery(row) : null;
};

export const listOutboundDeliveries = async (
  db: SqliteExecutor,
  options: {
    channel?: Channel;
    status?: OutboundDeliveryStatus;
    limit?: number;
  } = {},
): Promise<OutboundDeliveryRecord[]> => {
  const limit = options.limit ?? 50;
  const rows = options.channel
    ? await db.all<OutboundEventRow>(
        `SELECT * FROM channel_events
          WHERE direction = 'outbound' AND channel = ?
          ORDER BY updated_at DESC LIMIT ?`,
        options.channel,
        limit,
      )
    : await db.all<OutboundEventRow>(
        `SELECT * FROM channel_events
          WHERE direction = 'outbound'
          ORDER BY updated_at DESC LIMIT ?`,
        limit,
      );
  const mapped = rows.map(mapOutboundDelivery);
  return options.status ? mapped.filter((item) => item.delivery_status === options.status) : mapped;
};

/**
 * Returns outbox messages eligible for outbound dispatch right now:
 * - `queued` rows
 * - `retryable_failed` rows whose `next_retry_at <= now`
 * - `outbox.dispatch_status = 'pending'` rows with no outbound tracking row yet (crash recovery)
 * NEVER returns `delivered` or `unknown_outcome` rows.
 */
export const listDueOutboundOutbox = async (
  db: SqliteExecutor,
  channel: Channel,
  now: number,
  limit = 20,
): Promise<OutboxMessage[]> => {
  const targetChannel = `chat:${channel}`;
  const outboxRows = await db.all<OutboxRow>(
    `SELECT * FROM outbox
      WHERE target_channel = ? AND dispatch_status = 'pending'
      ORDER BY created_at ASC LIMIT ?`,
    targetChannel,
    Math.max(limit * 2, 50),
  );
  const due: OutboxMessage[] = [];
  for (const row of outboxRows) {
    if (due.length >= limit) break;
    const delivery = await getOutboundDelivery(db, channel, row.id);
    if (!delivery) {
      due.push(mapMessage(row));
      continue;
    }
    if (delivery.delivery_status === "queued") {
      due.push(mapMessage(row));
      continue;
    }
    if (
      delivery.delivery_status === "retryable_failed" &&
      delivery.next_retry_at !== null &&
      delivery.next_retry_at <= now
    ) {
      due.push(mapMessage(row));
    }
  }
  return due;
};

export const nextOutboundRetryAt = async (db: SqliteExecutor): Promise<number | null> => {
  const rows = await db.all<OutboundEventRow>(
    `SELECT * FROM channel_events
      WHERE direction = 'outbound' AND status IN ('received', 'failed')
      ORDER BY updated_at ASC LIMIT 100`,
  );
  let earliest: number | null = null;
  for (const row of rows) {
    const rec = mapOutboundDelivery(row);
    if (rec.delivery_status === "queued") {
      const candidate = rec.next_retry_at ?? rec.updated_at;
      if (earliest === null || candidate < earliest) earliest = candidate;
    } else if (rec.delivery_status === "retryable_failed" && rec.next_retry_at !== null) {
      if (earliest === null || rec.next_retry_at < earliest) earliest = rec.next_retry_at;
    }
  }
  return earliest;
};
