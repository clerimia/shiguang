import type { Routine, RoutineStatus, TimerRecord } from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { nextRunAt } from "../../lib/cron";

interface RoutineRow extends Record<string, SqlStorageValue> {
  id: string;
  title: string;
  prompt: string;
  crons_json: string;
  times_json: string;
  timezone: string;
  status: RoutineStatus;
  once: number;
  next_run_at: number | null;
  created_at: number;
  updated_at: number;
}

interface TimerRow extends Record<string, SqlStorageValue> {
  id: string;
  kind: "follow_up" | "schedule";
  session_id: string | null;
  routine_id: string | null;
  due_at: number;
  status: "pending" | "done" | "cancelled";
  note: string | null;
  payload_json: string;
  created_at: number;
  updated_at: number;
}

const parseArray = (json: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
};

const mapRoutine = (row: RoutineRow): Routine => ({
  id: row.id,
  title: row.title,
  prompt: row.prompt,
  times: parseArray(row.times_json),
  crons: parseArray(row.crons_json),
  timezone: row.timezone,
  status: row.status,
  once: row.once === 1,
  next_run_at: toIso(row.next_run_at),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const mapTimer = (row: TimerRow): TimerRecord => ({
  id: row.id,
  kind: row.kind,
  session_id: row.session_id,
  routine_id: row.routine_id,
  due_at: toIso(row.due_at)!,
  status: row.status,
  note: row.note,
});

/** The earliest moment any of the routine's schedules fires. */
export const earliestRunAt = (crons: string[], from: Date, timezone: string): number | null => {
  const candidates = crons
    .map((expression) => nextRunAt(expression, from, timezone))
    .filter((value): value is number => value !== null);
  return candidates.length > 0 ? Math.min(...candidates) : null;
};

export const listRoutines = (sql: SqlStorage): Routine[] =>
  sql.exec<RoutineRow>(`SELECT * FROM routines ORDER BY created_at DESC`).toArray().map(mapRoutine);

export const getRoutine = (sql: SqlStorage, id: string): Routine | null => {
  const row = sql.exec<RoutineRow>(`SELECT * FROM routines WHERE id = ?`, id).toArray()[0];
  return row ? mapRoutine(row) : null;
};

export const createRoutine = (
  sql: SqlStorage,
  input: {
    title: string;
    prompt: string;
    crons: string[];
    times: string[];
    timezone: string;
    once?: boolean;
  },
  now: number,
): Routine => {
  const next = earliestRunAt(input.crons, new Date(now), input.timezone);
  const id = newId("routine");
  sql.exec(
    `INSERT INTO routines
      (id, title, prompt, crons_json, times_json, timezone, status, once, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    id,
    input.title,
    input.prompt,
    JSON.stringify(input.crons),
    JSON.stringify(input.times),
    input.timezone,
    input.once ? 1 : 0,
    next,
    now,
    now,
  );
  return getRoutine(sql, id)!;
};

export const updateRoutine = (
  sql: SqlStorage,
  id: string,
  input: {
    title?: string;
    prompt?: string;
    crons?: string[];
    times?: string[];
    timezone?: string;
    status?: RoutineStatus;
    once?: boolean;
  },
  now: number,
): Routine | null => {
  const existing = getRoutine(sql, id);
  if (!existing) return null;
  const crons = input.crons ?? existing.crons;
  const times = input.times ?? existing.times;
  const timezone = input.timezone ?? existing.timezone;
  const status = input.status ?? existing.status;
  const next = status === "active" ? earliestRunAt(crons, new Date(now), timezone) : null;
  sql.exec(
    `UPDATE routines
        SET title = ?, prompt = ?, crons_json = ?, times_json = ?, timezone = ?,
            status = ?, once = ?, next_run_at = ?, updated_at = ?
      WHERE id = ?`,
    input.title ?? existing.title,
    input.prompt ?? existing.prompt,
    JSON.stringify(crons),
    JSON.stringify(times),
    timezone,
    status,
    (input.once ?? existing.once) ? 1 : 0,
    next,
    now,
    id,
  );
  return getRoutine(sql, id);
};

export const deleteRoutine = (sql: SqlStorage, id: string, now: number): boolean => {
  const existing = getRoutine(sql, id);
  if (!existing) return false;
  sql.exec(`DELETE FROM routines WHERE id = ?`, id);
  sql.exec(
    `UPDATE timers SET status = 'cancelled', updated_at = ? WHERE routine_id = ? AND status = 'pending'`,
    now,
    id,
  );
  return true;
};

export const routinesDue = (sql: SqlStorage, now: number): Routine[] =>
  sql
    .exec<RoutineRow>(
      `SELECT * FROM routines
        WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC`,
      now,
    )
    .toArray()
    .map(mapRoutine);

export const markRoutineScheduled = (
  sql: SqlStorage,
  id: string,
  next: number | null,
  now: number,
): void => {
  sql.exec(`UPDATE routines SET next_run_at = ?, updated_at = ? WHERE id = ?`, next, now, id);
};

/** A one-shot routine stops existing once it has fired. */
export const markRoutineEnded = (sql: SqlStorage, id: string, now: number): void => {
  sql.exec(
    `UPDATE routines SET status = 'ended', next_run_at = NULL, updated_at = ? WHERE id = ?`,
    now,
    id,
  );
};

export const nextRoutineRunAt = (sql: SqlStorage): number | null =>
  sql
    .exec<{ next: number | null }>(
      `SELECT MIN(next_run_at) AS next FROM routines WHERE status = 'active' AND next_run_at IS NOT NULL`,
    )
    .toArray()[0]?.next ?? null;

/* ------------------------------------------------------------------ */
/* Timers                                                              */
/* ------------------------------------------------------------------ */

export const createFollowUpTimer = (
  sql: SqlStorage,
  input: { dueAt: number; note: string; sessionId?: string | null },
  now: number,
): TimerRecord => {
  const id = newId("timer");
  sql.exec(
    `INSERT INTO timers
      (id, kind, session_id, routine_id, due_at, status, note, payload_json, created_at, updated_at)
     VALUES (?, 'follow_up', ?, NULL, ?, 'pending', ?, '{}', ?, ?)`,
    id,
    input.sessionId ?? null,
    input.dueAt,
    input.note,
    now,
    now,
  );
  return mapTimer(sql.exec<TimerRow>(`SELECT * FROM timers WHERE id = ?`, id).toArray()[0]!);
};

export const dueTimers = (sql: SqlStorage, now: number): TimerRow[] =>
  sql
    .exec<TimerRow>(
      `SELECT * FROM timers WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC`,
      now,
    )
    .toArray();

export const markTimerDone = (sql: SqlStorage, id: string, now: number): void => {
  sql.exec(`UPDATE timers SET status = 'done', updated_at = ? WHERE id = ?`, now, id);
};

export const listActiveTimers = (sql: SqlStorage, limit = 20): TimerRecord[] =>
  sql
    .exec<TimerRow>(
      `SELECT * FROM timers WHERE status = 'pending' ORDER BY due_at ASC LIMIT ?`,
      limit,
    )
    .toArray()
    .map(mapTimer);

export const nextTimerAt = (sql: SqlStorage): number | null =>
  sql
    .exec<{ next: number | null }>(
      `SELECT MIN(due_at) AS next FROM timers WHERE status = 'pending'`,
    )
    .toArray()[0]?.next ?? null;
