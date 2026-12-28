import type {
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
      return { ...part, status, summary };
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
