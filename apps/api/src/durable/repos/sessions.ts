import type {
  RunConclusion,
  RunOutcome,
  RunTrace,
  SessionKind,
  Task,
  TaskSource,
  TaskStatus,
  TriggerType,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";
import type { SqliteExecutor, SqliteValue } from "../sqlite";

export interface SessionRow {
  id: string;
  kind: SessionKind;
  title: string;
  status: TaskStatus;
  source: TaskSource;
  routine_id: string | null;
  workflow_id: string | null;
  conversation_id: number | null;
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

interface TraceRow {
  id: string;
  session_id: string;
  trigger_source: string;
  batched_event_count: number;
  steps_count: number;
  duration_ms: number;
  tokens_used: number;
  outcome: RunOutcome;
  production_kind: string | null;
  created_at: number;
}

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

export const mapTaskFromRow = (row: SessionRow): Task => ({
  id: row.id,
  title: row.title,
  status: row.status,
  source: row.source,
  routine_id: row.routine_id,
  conclusion: conclusionOf(row),
  turn_id: row.turn_id,
  origin_message_id: row.origin_message_id,
  has_unseen_result: hasUnseenResult(row),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

export const createSession = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    kind: SessionKind;
    title: string;
    source?: TaskSource;
    routineId?: string | null;
    conversationId?: number | null;
    turnId?: string | null;
    originMessageId?: string | null;
    triggerType?: TriggerType;
    triggerSource?: string;
    sourceThreadIds?: string[];
    status?: TaskStatus;
  },
  now: number,
): Promise<SessionRow> => {
  const id = input.id ?? newId(input.kind === "task" ? "task" : "sess");
  await db.run(
    `INSERT INTO sessions
      (id, kind, title, status, source, routine_id, workflow_id, conversation_id, turn_id,
       origin_message_id, trigger_type, trigger_source, conclusion_json, completed_at, seen_at,
       source_thread_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
    id,
    input.kind,
    input.title,
    input.status ?? "running",
    input.source ?? "user_request",
    input.routineId ?? null,
    input.conversationId ?? null,
    input.turnId ?? null,
    input.originMessageId ?? null,
    input.triggerType ?? "system",
    input.triggerSource ?? "manual",
    JSON.stringify(input.sourceThreadIds ?? []),
    now,
    now,
  );
  return (await getSession(db, id))!;
};

export const getSession = async (db: SqliteExecutor, id: string): Promise<SessionRow | null> =>
  (await db.get<SessionRow>(`SELECT * FROM sessions WHERE id = ?`, id)) ?? null;

export const getSessionByConversationId = async (
  db: SqliteExecutor,
  conversationId: number,
): Promise<SessionRow | null> =>
  (await db.get<SessionRow>(
    `SELECT * FROM sessions WHERE conversation_id = ? LIMIT 1`,
    conversationId,
  )) ?? null;

export const setSessionConversationId = async (
  db: SqliteExecutor,
  id: string,
  conversationId: number,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE sessions SET conversation_id = ?, updated_at = ? WHERE id = ?`,
    conversationId,
    now,
    id,
  );
};

export const listSessionIdByConversationMap = async (
  db: SqliteExecutor,
): Promise<Map<number, string>> => {
  const rows = await db.all<{ id: string; conversation_id: number }>(
    `SELECT id, conversation_id FROM sessions WHERE conversation_id IS NOT NULL`,
  );
  return new Map(rows.map((row) => [row.conversation_id, row.id]));
};

export const updateSessionStatus = async (
  db: SqliteExecutor,
  id: string,
  status: TaskStatus,
  now: number,
): Promise<void> => {
  const completedAt = status === "done" || status === "failed" ? now : null;
  await db.run(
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

export const reopenWaitingSession = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<boolean> => {
  const changed = await db.runCounted(
    `UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'waiting_approval'`,
    now,
    id,
  );
  return changed > 0;
};

/** Point a session at the turn it belongs to; later runs inherit this lineage. */
export const startTurn = async (
  db: SqliteExecutor,
  id: string,
  turnId: string,
  originMessageId: string | null,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE sessions SET turn_id = ?, origin_message_id = ?, updated_at = ? WHERE id = ?`,
    turnId,
    originMessageId,
    now,
    id,
  );
};

export const recordConclusion = async (
  db: SqliteExecutor,
  id: string,
  conclusion: RunConclusion,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE sessions SET conclusion_json = ?, updated_at = ? WHERE id = ?`,
    JSON.stringify(conclusion),
    now,
    id,
  );
};

export const markTaskSeen = async (db: SqliteExecutor, id: string, now: number): Promise<void> => {
  await db.run(`UPDATE sessions SET seen_at = ? WHERE id = ?`, now, id);
};

export const listTasks = async (
  db: SqliteExecutor,
  filter: { status?: TaskStatus; source?: TaskSource } = {},
): Promise<Task[]> => {
  const clauses: string[] = ["kind = 'task'"];
  const params: SqliteValue[] = [];
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.source) {
    clauses.push("source = ?");
    params.push(filter.source);
  }
  const rows = await db.all<SessionRow>(
    `SELECT * FROM sessions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC`,
    ...params,
  );
  return rows.map(mapTaskFromRow);
};

export const getTask = async (db: SqliteExecutor, id: string): Promise<Task | null> => {
  const row = await db.get<SessionRow>(`SELECT * FROM sessions WHERE id = ? AND kind = 'task'`, id);
  return row ? mapTaskFromRow(row) : null;
};

export const listRoutineRuns = async (db: SqliteExecutor, routineId: string): Promise<Task[]> => {
  const rows = await db.all<SessionRow>(
    `SELECT * FROM sessions WHERE kind = 'task' AND routine_id = ? ORDER BY created_at DESC`,
    routineId,
  );
  return rows.map(mapTaskFromRow);
};

export const taskConclusionsSince = async (
  db: SqliteExecutor,
  sinceMs: number,
  limit = 20,
): Promise<Array<{ sessionId: string; title: string; text: string }>> => {
  const rows = await db.all<{ id: string; title: string; conclusion_json: string | null }>(
    `SELECT id, title, conclusion_json
       FROM sessions
      WHERE kind = 'task' AND updated_at > ? AND conclusion_json IS NOT NULL
      ORDER BY updated_at DESC LIMIT ?`,
    sinceMs,
    limit,
  );
  return rows
    .map((row) => {
      const conclusion = parseJson<RunConclusion | null>(row.conclusion_json ?? "null", null);
      return {
        sessionId: row.id,
        title: row.title,
        text: conclusion ? truncate(conclusion.summary, 400) : "",
      };
    })
    .filter((row) => row.text.trim().length > 0);
};

export const countActiveTasks = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM sessions
      WHERE kind = 'task' AND status IN ('running','waiting_approval')`,
  );
  return Number(row?.count ?? 0);
};

export const tokensInRange = async (
  db: SqliteExecutor,
  from: number,
  until: number,
): Promise<number> => {
  const row = await db.get<{ total: number }>(
    `SELECT COALESCE(SUM(tokens_used), 0) AS total FROM run_traces WHERE created_at >= ? AND created_at < ?`,
    from,
    until,
  );
  return row?.total ?? 0;
};

// Charge each generation before its tools can park for approval. The native
// run's first entry stays fixed across tool rounds, including after eviction.
export const accrueUsage = async (
  db: SqliteExecutor,
  run: { id: string; sessionId: string; source: string; request: string },
  tokens: number,
  dayStart: number,
  now: number,
): Promise<boolean> => {
  // Keep the bounded set of generation attempts only on the open slice.
  const previous = await db.get<{ requests_json: string | null; outcome: string }>(
    "SELECT requests_json, outcome FROM run_traces WHERE id = ?",
    run.id,
  );
  if (previous && previous.outcome !== "deferred") return false;
  const requests: string[] = JSON.parse(previous?.requests_json ?? "[]");
  if (requests.includes(run.request)) return false;
  requests.push(run.request);
  // Close yesterday's slice when a parked run crosses midnight.
  await db.run(
    `UPDATE run_traces SET id = id || ':' || created_at, outcome = 'silent', requests_json = NULL
       WHERE id = ? AND outcome = 'deferred' AND created_at < ?`,
    run.id,
    dayStart,
  );
  await db.run(
    `INSERT INTO run_traces (id, session_id, trigger_source, batched_event_count, steps_count, duration_ms, tokens_used, outcome, created_at, requests_json)
     VALUES (?, ?, ?, 1, 1, 0, ?, 'deferred', ?, ?)
     ON CONFLICT(id) DO UPDATE SET tokens_used = tokens_used + excluded.tokens_used,
       steps_count = steps_count + 1, requests_json = excluded.requests_json`,
    run.id,
    run.sessionId,
    run.source,
    tokens,
    now,
    JSON.stringify(requests),
  );
  return true;
};

export const recordRunTrace = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    sessionId: string;
    triggerSource: string;
    batchedEventCount: number;
    stepsCount?: number;
    durationMs: number;
    tokensUsed: number;
    outcome: RunOutcome;
    productionKind?: string | null;
  },
  now: number,
): Promise<string> => {
  const id = input.id ?? newId("run");
  await db.run(
    `INSERT INTO run_traces
      (id, session_id, trigger_source, batched_event_count, steps_count, duration_ms, tokens_used, outcome, production_kind, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET batched_event_count = excluded.batched_event_count,
       steps_count = MAX(steps_count, excluded.steps_count), trigger_source = excluded.trigger_source, duration_ms = excluded.duration_ms,
       outcome = excluded.outcome, production_kind = excluded.production_kind, requests_json = NULL
     WHERE run_traces.outcome = 'deferred'`,
    id,
    input.sessionId,
    input.triggerSource,
    input.batchedEventCount,
    input.stepsCount ?? 0,
    input.durationMs,
    input.tokensUsed,
    input.outcome,
    input.productionKind ?? null,
    now,
  );
  return id;
};

export const listRunTraces = async (db: SqliteExecutor, limit = 20): Promise<RunTrace[]> => {
  const rows = await db.all<TraceRow>(
    `SELECT * FROM run_traces ORDER BY created_at DESC LIMIT ?`,
    limit,
  );
  return rows.map((row) => ({
    id: row.id,
    session_id: row.session_id,
    trigger_source: row.trigger_source,
    batched_event_count: row.batched_event_count,
    steps_count: row.steps_count ?? 0,
    duration_ms: row.duration_ms,
    tokens_used: row.tokens_used,
    outcome: row.outcome,
    production_kind: row.production_kind as RunTrace["production_kind"],
    created_at: toIso(row.created_at)!,
  }));
};

export const latestDreamingRunIds = async (db: SqliteExecutor, limit = 5): Promise<string[]> => {
  const rows = await db.all<{ source_run_id: string }>(
    `SELECT DISTINCT source_run_id FROM memory_revisions
      WHERE source_run_id IS NOT NULL ORDER BY created_at DESC LIMIT ?`,
    limit,
  );
  return rows.map((row) => row.source_run_id);
};
