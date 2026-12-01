import type {
  RunConclusion,
  RunOutcome,
  RunTrace,
  SessionKind,
  Task,
  TaskSource,
  TaskStatus,
  TaskStep,
  TriggerType,
  UserMessage,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";

export interface SessionRow extends Record<string, SqlStorageValue> {
  id: string;
  kind: SessionKind;
  title: string;
  status: TaskStatus;
  source: TaskSource;
  routine_id: string | null;
  workflow_id: string | null;
  turn_id: string | null;
  origin_message_id: string | null;
  trigger_type: TriggerType;
  trigger_source: string;
  conclusion_json: string | null;
  completed_at: number | null;
  seen_at: number | null;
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
  production_kind: string | null;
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

export const statusSummary = (status: TaskStatus): string => {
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

const conclusionOf = (row: SessionRow): RunConclusion | null =>
  row.conclusion_json ? parseJson<RunConclusion | null>(row.conclusion_json, null) : null;

const hasUnseenResult = (row: SessionRow): boolean => {
  if (!row.conclusion_json || row.completed_at === null) return false;
  return row.completed_at > (row.seen_at ?? 0);
};

const mapTask = (row: SessionRow): Task => {
  const conclusion = conclusionOf(row);
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    source: row.source,
    routine_id: row.routine_id,
    conclusion,
    turn_id: row.turn_id,
    origin_message_id: row.origin_message_id,
    has_unseen_result: hasUnseenResult(row),
    created_at: toIso(row.created_at)!,
    updated_at: toIso(row.updated_at)!,
  };
};

export const createSession = (
  sql: SqlStorage,
  input: {
    id?: string;
    kind: SessionKind;
    title: string;
    source?: TaskSource;
    routineId?: string | null;
    turnId?: string | null;
    originMessageId?: string | null;
    triggerType?: TriggerType;
    triggerSource?: string;
    sourceThreadIds?: string[];
    status?: TaskStatus;
  },
  now: number,
): SessionRow => {
  const id = input.id ?? newId(input.kind === "task" ? "task" : "sess");
  sql.exec(
    `INSERT INTO sessions
      (id, kind, title, status, source, routine_id, workflow_id, turn_id, origin_message_id,
       trigger_type, trigger_source, conclusion_json, completed_at, seen_at,
       source_thread_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
    id,
    input.kind,
    input.title,
    input.status ?? "running",
    input.source ?? "user_request",
    input.routineId ?? null,
    input.turnId ?? null,
    input.originMessageId ?? null,
    input.triggerType ?? "system",
    input.triggerSource ?? "manual",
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
  const completedAt = status === "done" || status === "failed" ? now : null;
  sql.exec(
    `UPDATE sessions
        SET status = ?, updated_at = ?,
            completed_at = COALESCE(?, completed_at)
      WHERE id = ?`,
    status,
    now,
    completedAt,
    id,
  );
};

export const setSessionWorkflow = (
  sql: SqlStorage,
  id: string,
  workflowId: string | null,
  now: number,
): void => {
  sql.exec(`UPDATE sessions SET workflow_id = ?, updated_at = ? WHERE id = ?`, workflowId, now, id);
};

/** Point a session at the turn it belongs to; later runs inherit this lineage. */
export const startTurn = (
  sql: SqlStorage,
  id: string,
  turnId: string,
  originMessageId: string | null,
  now: number,
): void => {
  sql.exec(
    `UPDATE sessions SET turn_id = ?, origin_message_id = ?, updated_at = ? WHERE id = ?`,
    turnId,
    originMessageId,
    now,
    id,
  );
};

export const recordConclusion = (
  sql: SqlStorage,
  id: string,
  conclusion: RunConclusion,
  now: number,
): void => {
  sql.exec(
    `UPDATE sessions SET conclusion_json = ?, updated_at = ? WHERE id = ?`,
    JSON.stringify(conclusion),
    now,
    id,
  );
};

export const markTaskSeen = (sql: SqlStorage, id: string, now: number): void => {
  sql.exec(`UPDATE sessions SET seen_at = ? WHERE id = ?`, now, id);
};

export const listTasks = (
  sql: SqlStorage,
  filter: { status?: TaskStatus; source?: TaskSource } = {},
): Task[] => {
  const clauses: string[] = ["kind = 'task'"];
  const params: SqlStorageValue[] = [];
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.source) {
    clauses.push("source = ?");
    params.push(filter.source);
  }
  const rows = sql
    .exec<SessionRow>(
      `SELECT * FROM sessions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC`,
      ...params,
    )
    .toArray();
  return rows.map(mapTask);
};

export const getTask = (sql: SqlStorage, id: string): Task | null => {
  const row = sql
    .exec<SessionRow>(`SELECT * FROM sessions WHERE id = ? AND kind = 'task'`, id)
    .toArray()[0];
  return row ? mapTask(row) : null;
};

export const listRoutineRuns = (sql: SqlStorage, routineId: string): Task[] =>
  sql
    .exec<SessionRow>(
      `SELECT * FROM sessions WHERE kind = 'task' AND routine_id = ? ORDER BY created_at DESC`,
      routineId,
    )
    .toArray()
    .map(mapTask);

export const taskConclusionsSince = (
  sql: SqlStorage,
  sinceMs: number,
  limit = 20,
): Array<{ sessionId: string; title: string; text: string }> =>
  sql
    .exec<{ id: string; title: string; conclusion_json: string | null }>(
      `SELECT id, title, conclusion_json
         FROM sessions
        WHERE kind = 'task' AND updated_at > ? AND conclusion_json IS NOT NULL
        ORDER BY updated_at DESC LIMIT ?`,
      sinceMs,
      limit,
    )
    .toArray()
    .map((row) => {
      const conclusion = parseJson<RunConclusion | null>(row.conclusion_json ?? "null", null);
      return {
        sessionId: row.id,
        title: row.title,
        text: conclusion ? truncate(conclusion.summary, 400) : "",
      };
    })
    .filter((row) => row.text.trim().length > 0);

export const countActiveTasks = (sql: SqlStorage): number =>
  Number(
    sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM sessions
          WHERE kind = 'task' AND status IN ('running','waiting_approval')`,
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
  turnId: string | null,
  now: number,
): UserMessage => {
  const row = appendMessage(sql, { sessionId, role: "user", content: { text } }, now);
  return {
    id: row.id,
    session_id: sessionId,
    content: text,
    turn_id: turnId,
    created_at: toIso(now)!,
  };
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

/**
 * The input of the current turn: every user message sent after the last
 * assistant or tool message. A self contained run starts from exactly this.
 */
export const turnInput = (sql: SqlStorage, sessionId: string): string =>
  sql
    .exec<MessageRow>(
      `SELECT content_json FROM session_messages
        WHERE session_id = ? AND role = 'user'
          AND created_at > COALESCE(
            (SELECT MAX(created_at) FROM session_messages
              WHERE session_id = ? AND role IN ('assistant','tool')), 0)
        ORDER BY created_at ASC`,
      sessionId,
      sessionId,
    )
    .toArray()
    .map((row) => parseJson<StoredUserContent>(row.content_json, { text: "" }).text)
    .filter((text) => text.trim().length > 0)
    .join("\n\n");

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
  const turnId = getSession(sql, sessionId)?.turn_id ?? null;
  return rows.reverse().map((row) => ({
    id: row.id,
    session_id: sessionId,
    content: parseJson<StoredUserContent>(row.content_json, { text: "" }).text,
    turn_id: turnId,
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
    productionKind?: string | null;
  },
  now: number,
): string => {
  const id = newId("run");
  sql.exec(
    `INSERT INTO run_traces
      (id, session_id, trigger_source, batched_event_count, duration_ms, tokens_used, outcome, production_kind, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.sessionId,
    input.triggerSource,
    input.batchedEventCount,
    input.durationMs,
    input.tokensUsed,
    input.outcome,
    input.productionKind ?? null,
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
      production_kind: row.production_kind as RunTrace["production_kind"],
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
