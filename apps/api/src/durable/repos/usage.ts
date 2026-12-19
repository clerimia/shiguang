import type { SettingsUsage } from "@shiguang/shared";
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
    WITH days AS (SELECT json_extract(value,'$.date') AS date,
      json_extract(value,'$.start') AS start_at,json_extract(value,'$.end') AS end_at FROM json_each(?)),
    counts AS (
      SELECT days.date,
        COALESCE(SUM(json_extract(t.requests_json,'$.input')),0) AS input_tokens,
        COALESCE(SUM(json_extract(t.requests_json,'$.output')),0) AS output_tokens,
        COALESCE(SUM(t.tokens_used),0) AS total_tokens,
        SUM(COALESCE(json_extract(t.requests_json,'$.calls'),
          CASE WHEN t.tokens_used>0 THEN MAX(t.steps_count,1) ELSE 0 END)) AS calls
      FROM days LEFT JOIN run_traces t ON t.created_at>=days.start_at AND t.created_at<days.end_at
      GROUP BY days.date
    )
    SELECT *,MAX(total_tokens-input_tokens-output_tokens,0) AS unclassified_tokens
    FROM counts ORDER BY date`,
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
