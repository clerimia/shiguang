import type { RunOutcome, SettingsUsage } from "@shiguang/shared";
import { newId } from "@shiguang/shared";
import { localDateKey, localDayRange } from "../../lib/time";
import type { SqliteExecutor } from "../sqlite";

type Day = SettingsUsage["daily"][number];

function totals(days: Day[]): SettingsUsage["today"] {
  const result = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    calls: 0,
    unclassified_tokens: 0,
  };
  for (const day of days) {
    result.input_tokens += day.input_tokens;
    result.output_tokens += day.output_tokens;
    result.total_tokens += day.total_tokens;
    result.unclassified_tokens += day.unclassified_tokens;
    result.calls += day.calls;
  }
  return result;
}

export async function readUsage(
  db: SqliteExecutor,
  timezone: string,
  now: number,
  budget: number | null,
  held: boolean,
): Promise<SettingsUsage> {
  const ranges = [];
  let cursor = now;
  for (let i = 0; i < 30; i++) {
    const [start, end] = localDayRange(timezone, cursor);
    ranges.push({ date: localDateKey(timezone, cursor), start, end });
    cursor = start - 1;
  }
  const daily = await db.all<Day>(
    `
    WITH days AS (
      SELECT json_extract(value, '$.date') AS date,
             json_extract(value, '$.start') AS start_at,
             json_extract(value, '$.end') AS end_at
        FROM json_each(?)
    ),
    counts AS (
      SELECT days.date,
             COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
             COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
             COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
             COUNT(u.id) AS calls
        FROM days
        LEFT JOIN usage_logs u ON u.created_at >= days.start_at AND u.created_at < days.end_at
       GROUP BY days.date
    )
    SELECT date, input_tokens, output_tokens, total_tokens, calls,
           MAX(total_tokens - input_tokens - output_tokens, 0) AS unclassified_tokens
      FROM counts
     ORDER BY date`,
    JSON.stringify(ranges),
  );
  const today = totals(daily.slice(-1));
  return {
    today,
    last_7_days: totals(daily.slice(-7)),
    last_30_days: totals(daily),
    daily,
    daily_token_budget: budget,
    budget_exhausted: budget !== null && today.total_tokens >= budget,
    circuit_open: held,
  };
}

export const tokensInRange = async (
  db: SqliteExecutor,
  from: number,
  until: number,
): Promise<number> => {
  const row = await db.get<{ total: number }>(
    `SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_logs WHERE created_at >= ? AND created_at < ?`,
    from,
    until,
  );
  return Number(row?.total ?? 0);
};

export const accrueUsage = async (
  db: SqliteExecutor,
  input: {
    runId: string;
    requestId: string;
    sessionId: string;
    source: string;
    provider?: string;
    model?: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  },
  dayStart: number,
  now: number,
): Promise<boolean> => {
  const inserted = await db.runCounted(
    `INSERT OR IGNORE INTO usage_logs
      (id, run_id, request_id, provider, model, input_tokens, output_tokens, total_tokens, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId("usg"),
    input.runId,
    input.requestId,
    input.provider ?? "",
    input.model ?? "",
    input.inputTokens,
    input.outputTokens,
    input.totalTokens,
    now,
  );
  if (!inserted) return false;

  await db.run(
    `UPDATE run_traces SET id = id || ':' || created_at, outcome = 'silent'
      WHERE id = ? AND outcome = 'deferred' AND created_at < ?`,
    input.runId,
    dayStart,
  );
  await db.run(
    `INSERT INTO run_traces
      (id, session_id, task_id, run_id, trigger_source, batched_event_count, steps_count, duration_ms, tokens_used, outcome, created_at)
     VALUES (?, ?, NULL, ?, ?, 1, 1, 0, ?, 'deferred', ?)
     ON CONFLICT(id) DO UPDATE SET
       tokens_used = tokens_used + excluded.tokens_used,
       steps_count = steps_count + 1`,
    input.runId,
    input.sessionId,
    input.runId,
    input.source,
    input.totalTokens,
    now,
  );
  return true;
};

export const recordRunTrace = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    sessionId: string;
    taskId?: string | null;
    runId?: string | null;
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
  const id = input.id ?? newId("trace");
  await db.run(
    `INSERT INTO run_traces
      (id, session_id, task_id, run_id, trigger_source, batched_event_count, steps_count,
       duration_ms, tokens_used, outcome, production_kind, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       batched_event_count = excluded.batched_event_count,
       steps_count = MAX(steps_count, excluded.steps_count),
       trigger_source = excluded.trigger_source,
       duration_ms = excluded.duration_ms,
       outcome = excluded.outcome,
       production_kind = excluded.production_kind
     WHERE run_traces.outcome = 'deferred'`,
    id,
    input.sessionId,
    input.taskId ?? null,
    input.runId ?? null,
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
