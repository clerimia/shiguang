import type {
  SessionKind,
  Task,
  TaskStatus,
  TaskStep,
  UserMessage,
  RunOutcome,
  RunTrace,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";

export interface SessionRow extends Record<string, SqlStorageValue> {
  id: string;
  kind: SessionKind;
  routine_id: string | null;
  workflow_id: string | null;
  title: string;
  status: TaskStatus;
  source_thread_ids_json: string;
  created_at: number;
  updated_at: number;
}

interface MessageRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string;
  role: "user" | "assistant" | "tool" | "step" | "system";
  step_name: string | null;
  content_json: string;
  created_at: number;
}

interface TraceRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string;
  trigger_source: string;
  batched_event_count: number;
  duration_ms: number;
  tokens_used: number;
  outcome: RunOutcome;
  created_at: number;
}

export type StoredUserContent = { text: string };
export type StoredAssistantContent = {
  text: string;
  toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
};
export type StoredToolContent = { toolCallId: string; name: string; content: string };
export type StoredStepContent = { status: "started" | "done" | "failed"; detail: string };

const parseJson = <T>(value: string, fallback: T): T => {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

const summaryFor = (status: TaskStatus, lastText: string | undefined): string => {
  if (lastText?.trim()) return truncate(lastText.replaceAll(/\s+/g, " ").trim(), 120);
  switch (status) {
    case "running":
      return "正在推进";
    case "waiting_approval":
      return "等待你的确认";
    case "done":
      return "已完成";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已中止";
  }
};

export const createSession = (
  sql: SqlStorage,
  input: {
    id?: string;
    kind: SessionKind;
    title: string;
    routineId?: string | null;
    sourceThreadIds?: string[];
    status?: TaskStatus;
  },
  now: number,
): SessionRow => {
  const id = input.id ?? newId(input.kind === "task" ? "task" : "sess");
  sql.exec(
    `INSERT INTO sessions
      (id, kind, routine_id, workflow_id, title, status, source_thread_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    id,
    input.kind,
    input.routineId ?? null,
    input.title,
    input.status ?? "running",
    JSON.stringify(input.sourceThreadIds ?? []),
    now,
    now,
  );
  return getSession(sql, id)!;
};

export const getSession = (sql: SqlStorage, id: string): SessionRow | null =>
  sql.exec<SessionRow>(`SELECT * FROM sessions WHERE id = ?`, id).toArray()[0] ?? null;

export const updateSessionStatus = (
  sql: SqlStorage,
  id: string,
  status: TaskStatus,
  now: number,
): void => {
  sql.exec(`UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?`, status, now, id);
};

export const setSessionWorkflow = (
  sql: SqlStorage,
  id: string,
  workflowId: string | null,
  now: number,
): void => {
  sql.exec(`UPDATE sessions SET workflow_id = ?, updated_at = ? WHERE id = ?`, workflowId, now, id);
};

export const listTasks = (sql: SqlStorage, status?: TaskStatus): Task[] => {
  const rows = status
    ? sql
        .exec<SessionRow & { last_text: string | null }>(
          `SELECT s.*, (
              SELECT m.content_json FROM session_messages m
               WHERE m.session_id = s.id AND m.role = 'assistant'
               ORDER BY m.created_at DESC LIMIT 1
           ) AS last_text
           FROM sessions s
           WHERE s.kind IN ('task','routine_run') AND s.status = ?
           ORDER BY s.created_at DESC`,
          status,
        )
        .toArray()
    : sql
        .exec<SessionRow & { last_text: string | null }>(
          `SELECT s.*, (
              SELECT m.content_json FROM session_messages m
               WHERE m.session_id = s.id AND m.role = 'assistant'
               ORDER BY m.created_at DESC LIMIT 1
           ) AS last_text
           FROM sessions s
           WHERE s.kind IN ('task','routine_run')
           ORDER BY s.created_at DESC`,
        )
        .toArray();
  return rows.map((row) => {
    const assistant = row.last_text
      ? parseJson<StoredAssistantContent>(row.last_text, { text: "", toolCalls: [] })
      : { text: "", toolCalls: [] };
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      routine_id: row.routine_id,
      summary: summaryFor(row.status, assistant.text),
      created_at: toIso(row.created_at)!,
      updated_at: toIso(row.updated_at)!,
    };
  });
};

export const getTask = (sql: SqlStorage, id: string): Task | null => {
  const row = sql
    .exec<SessionRow & { last_text: string | null }>(
      `SELECT s.*, (
          SELECT m.content_json FROM session_messages m
           WHERE m.session_id = s.id AND m.role = 'assistant'
           ORDER BY m.created_at DESC LIMIT 1
       ) AS last_text
       FROM sessions s
       WHERE s.id = ? AND s.kind IN ('task','routine_run')`,
      id,
    )
    .toArray()[0];
  if (!row) return null;
  const assistant = row.last_text
    ? parseJson<StoredAssistantContent>(row.last_text, { text: "", toolCalls: [] })
    : { text: "", toolCalls: [] };
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    routine_id: row.routine_id,
    summary: summaryFor(row.status, assistant.text),
    created_at: toIso(row.created_at)!,
    updated_at: toIso(row.updated_at)!,
  };
};

export const taskConclusionsSince = (
  sql: SqlStorage,
  sinceMs: number,
  limit = 20,
): Array<{ sessionId: string; title: string; text: string }> =>
  sql
    .exec<{ id: string; title: string; content_json: string }>(
      `SELECT s.id, s.title, m.content_json
         FROM sessions s
         JOIN session_messages m ON m.session_id = s.id AND m.role = 'assistant'
        WHERE s.kind IN ('task','routine_run')
          AND s.updated_at > ?
          AND m.id = (
            SELECT m2.id FROM session_messages m2
             WHERE m2.session_id = s.id AND m2.role = 'assistant'
             ORDER BY m2.created_at DESC LIMIT 1
          )
        ORDER BY s.updated_at DESC LIMIT ?`,
      sinceMs,
      limit,
    )
    .toArray()
    .map((row) => {
      const parsed = parseJson<StoredAssistantContent>(row.content_json, {
        text: "",
        toolCalls: [],
      });
      return { sessionId: row.id, title: row.title, text: parsed.text };
    })
    .filter((row) => row.text.trim().length > 0);

export const countActiveTasks = (sql: SqlStorage): number =>
  Number(
    sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM sessions
          WHERE kind IN ('task','routine_run') AND status IN ('running','waiting_approval')`,
      )
      .toArray()[0]?.count ?? 0,
  );

export const appendMessage = (
  sql: SqlStorage,
  input: {
    sessionId: string;
    role: "user" | "assistant" | "tool" | "step" | "system";
    content: unknown;
    stepName?: string | null;
  },
  now: number,
): MessageRow => {
  const id = newId("msg");
  sql.exec(
    `INSERT INTO session_messages (id, session_id, role, step_name, content_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    id,
    input.sessionId,
    input.role,
    input.stepName ?? null,
    JSON.stringify(input.content),
    now,
  );
  sql.exec(`UPDATE sessions SET updated_at = ? WHERE id = ?`, now, input.sessionId);
  return {
    id,
    session_id: input.sessionId,
    role: input.role,
    step_name: input.stepName ?? null,
    content_json: JSON.stringify(input.content),
    created_at: now,
  };
};

export const appendUserMessage = (
  sql: SqlStorage,
  sessionId: string,
  text: string,
  now: number,
): UserMessage => {
  const row = appendMessage(sql, { sessionId, role: "user", content: { text } }, now);
  return { id: row.id, session_id: sessionId, content: text, created_at: toIso(now)! };
};

export const recordStep = (
  sql: SqlStorage,
  sessionId: string,
  stepName: string,
  status: "started" | "done" | "failed",
  detail: string,
  now: number,
): void => {
  appendMessage(
    sql,
    {
      sessionId,
      role: "step",
      stepName,
      content: { status, detail } satisfies StoredStepContent,
    },
    now,
  );
};

export const getRecentMessages = (sql: SqlStorage, sessionId: string, limit = 40): MessageRow[] => {
  const rows = sql
    .exec<MessageRow>(
      `SELECT * FROM session_messages
        WHERE session_id = ? AND role IN ('user','assistant','tool')
        ORDER BY created_at DESC LIMIT ?`,
      sessionId,
      limit,
    )
    .toArray();
  return rows.reverse();
};

export const listUserMessages = (
  sql: SqlStorage,
  sessionId: string,
  beforeMs: number | null,
  limit: number,
): UserMessage[] => {
  const rows = beforeMs
    ? sql
        .exec<MessageRow>(
          `SELECT * FROM session_messages
            WHERE session_id = ? AND role = 'user' AND created_at < ?
            ORDER BY created_at DESC LIMIT ?`,
          sessionId,
          beforeMs,
          limit,
        )
        .toArray()
    : sql
        .exec<MessageRow>(
          `SELECT * FROM session_messages
            WHERE session_id = ? AND role = 'user'
            ORDER BY created_at DESC LIMIT ?`,
          sessionId,
          limit,
        )
        .toArray();
  return rows.reverse().map((row) => ({
    id: row.id,
    session_id: sessionId,
    content: parseJson<StoredUserContent>(row.content_json, { text: "" }).text,
    created_at: toIso(row.created_at)!,
  }));
};

export const getSteps = (sql: SqlStorage, sessionId: string): TaskStep[] =>
  sql
    .exec<MessageRow>(
      `SELECT * FROM session_messages WHERE session_id = ? AND role = 'step'
        ORDER BY created_at ASC`,
      sessionId,
    )
    .toArray()
    .map((row) => {
      const content = parseJson<StoredStepContent>(row.content_json, {
        status: "done",
        detail: "",
      });
      return {
        id: row.id,
        step_name: row.step_name ?? "步骤",
        status: content.status,
        detail: content.detail,
        created_at: toIso(row.created_at)!,
      };
    });

export const recordRunTrace = (
  sql: SqlStorage,
  input: {
    sessionId: string;
    triggerSource: string;
    batchedEventCount: number;
    durationMs: number;
    tokensUsed: number;
    outcome: RunOutcome;
  },
  now: number,
): string => {
  const id = newId("run");
  sql.exec(
    `INSERT INTO run_traces
      (id, session_id, trigger_source, batched_event_count, duration_ms, tokens_used, outcome, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.sessionId,
    input.triggerSource,
    input.batchedEventCount,
    input.durationMs,
    input.tokensUsed,
    input.outcome,
    now,
  );
  return id;
};

export const listRunTraces = (sql: SqlStorage, limit = 20): RunTrace[] =>
  sql
    .exec<TraceRow>(`SELECT * FROM run_traces ORDER BY created_at DESC LIMIT ?`, limit)
    .toArray()
    .map((row) => ({
      id: row.id,
      session_id: row.session_id,
      trigger_source: row.trigger_source,
      batched_event_count: row.batched_event_count,
      duration_ms: row.duration_ms,
      tokens_used: row.tokens_used,
      outcome: row.outcome,
      created_at: toIso(row.created_at)!,
    }));

export const latestDreamingRunIds = (sql: SqlStorage, limit = 5): string[] =>
  sql
    .exec<{ source_run_id: string }>(
      `SELECT DISTINCT source_run_id FROM memory_revisions
        WHERE source_run_id IS NOT NULL ORDER BY created_at DESC LIMIT ?`,
      limit,
    )
    .toArray()
    .map((row) => row.source_run_id);
