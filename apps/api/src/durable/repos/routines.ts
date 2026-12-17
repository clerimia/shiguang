import type { Routine, RoutineStatus, TimerRecord } from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { nextRunAt } from "../../lib/cron";
import type { SqliteExecutor } from "../sqlite";

interface RoutineRow {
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

export interface TimerRow {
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

export const listRoutines = async (db: SqliteExecutor): Promise<Routine[]> => {
  const rows = await db.all<RoutineRow>(`SELECT * FROM routines ORDER BY created_at DESC`);
  return rows.map(mapRoutine);
};

export const getRoutine = async (db: SqliteExecutor, id: string): Promise<Routine | null> => {
  const row = await db.get<RoutineRow>(`SELECT * FROM routines WHERE id = ?`, id);
  return row ? mapRoutine(row) : null;
};

export const createRoutine = async (
  db: SqliteExecutor,
  input: {
    title: string;
    prompt: string;
    crons: string[];
    times: string[];
    timezone: string;
    once?: boolean;
  },
  now: number,
): Promise<Routine> => {
  const next = earliestRunAt(input.crons, new Date(now), input.timezone);
  const id = newId("routine");
  await db.run(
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
  return (await getRoutine(db, id))!;
};

export const updateRoutine = async (
  db: SqliteExecutor,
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
): Promise<Routine | null> => {
  const existing = await getRoutine(db, id);
  if (!existing) return null;
  const crons = input.crons ?? existing.crons;
  const times = input.times ?? existing.times;
  const timezone = input.timezone ?? existing.timezone;
  const status = input.status ?? existing.status;
  const next = status === "active" ? earliestRunAt(crons, new Date(now), timezone) : null;
  await db.run(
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
  return getRoutine(db, id);
};

export const deleteRoutine = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<boolean> => {
  const existing = await getRoutine(db, id);
  if (!existing) return false;
  await db.run(`DELETE FROM routines WHERE id = ?`, id);
  await db.run(
    `UPDATE timers SET status = 'cancelled', updated_at = ? WHERE routine_id = ? AND status = 'pending'`,
    now,
    id,
  );
  return true;
};

export const routinesDue = async (db: SqliteExecutor, now: number): Promise<Routine[]> => {
  const rows = await db.all<RoutineRow>(
    `SELECT * FROM routines
      WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
      ORDER BY next_run_at ASC`,
    now,
  );
  return rows.map(mapRoutine);
};

export const markRoutineScheduled = async (
  db: SqliteExecutor,
  id: string,
  next: number | null,
  now: number,
): Promise<void> => {
  await db.run(`UPDATE routines SET next_run_at = ?, updated_at = ? WHERE id = ?`, next, now, id);
};

/** A one-shot routine stops existing once it has fired. */
export const markRoutineEnded = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE routines SET status = 'ended', next_run_at = NULL, updated_at = ? WHERE id = ?`,
    now,
    id,
  );
};

export const nextRoutineRunAt = async (db: SqliteExecutor): Promise<number | null> => {
  const row = await db.get<{ next: number | null }>(
    `SELECT MIN(next_run_at) AS next FROM routines WHERE status = 'active' AND next_run_at IS NOT NULL`,
  );
  return row?.next ?? null;
};

/* ------------------------------------------------------------------ */
/* Timers                                                              */
/* ------------------------------------------------------------------ */

export const createFollowUpTimer = async (
  db: SqliteExecutor,
  input: { dueAt: number; note: string; sessionId?: string | null },
  now: number,
): Promise<TimerRecord> => {
  const id = newId("timer");
  await db.run(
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
  return mapTimer((await db.get<TimerRow>(`SELECT * FROM timers WHERE id = ?`, id))!);
};

export const dueTimers = async (db: SqliteExecutor, now: number): Promise<TimerRow[]> =>
  db.all<TimerRow>(
    `SELECT * FROM timers WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC`,
    now,
  );

export const markTimerDone = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<void> => {
  await db.run(`UPDATE timers SET status = 'done', updated_at = ? WHERE id = ?`, now, id);
};

export const listActiveTimers = async (
  db: SqliteExecutor,
  limit = 20,
): Promise<TimerRecord[]> => {
  const rows = await db.all<TimerRow>(
    `SELECT * FROM timers WHERE status = 'pending' ORDER BY due_at ASC LIMIT ?`,
    limit,
  );
  return rows.map(mapTimer);
};

export const nextTimerAt = async (db: SqliteExecutor): Promise<number | null> => {
  const row = await db.get<{ next: number | null }>(
    `SELECT MIN(due_at) AS next FROM timers WHERE status = 'pending'`,
  );
  return row?.next ?? null;
};
