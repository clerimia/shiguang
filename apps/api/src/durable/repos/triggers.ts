import type { Bot, Channel, OverlapPolicy, TaskTrigger, TriggerKind } from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { nextRunAt } from "../../lib/cron";
import { cronForTime } from "../schema";
import type { SqliteExecutor, SqliteValue } from "../sqlite";
import { markTaskRunSkipped } from "./tasks";

export interface ChannelRootRow {
  channel: Channel;
  conversation_id: number;
  task_id: string;
  run_id: string;
  created_at: number;
  updated_at: number;
}

export interface TaskTriggerRow {
  id: string;
  task_id: string;
  trigger_kind: TriggerKind;
  cron_expr: string | null;
  fire_at: number | null;
  timezone: string;
  target_channel: Channel;
  enabled: number;
  overlap_policy: OverlapPolicy;
  misfire_grace_ms: number;
  next_fire_at: number | null;
  last_fired_at: number | null;
  created_at: number;
  updated_at: number;
}

export const DEFAULT_MISFIRE_GRACE_MS = 30 * 60_000;

export const mapTaskTrigger = (row: TaskTriggerRow): TaskTrigger => ({
  id: row.id,
  task_id: row.task_id,
  trigger_kind: row.trigger_kind,
  cron_expr: row.cron_expr,
  fire_at: toIso(row.fire_at),
  timezone: row.timezone || "Asia/Shanghai",
  target_channel: row.target_channel === "feishu" ? "feishu" : "web",
  enabled: row.enabled === 1,
  overlap_policy: row.overlap_policy,
  misfire_grace_ms: row.misfire_grace_ms,
  next_fire_at: toIso(row.next_fire_at),
  last_fired_at: toIso(row.last_fired_at),
});

/* ---------------------------------------------------------------- */
/* Channel Roots (`1 Channel <-> 1 Root Session`)                    */
/* ---------------------------------------------------------------- */

export const getChannelRoot = async (
  db: SqliteExecutor,
  channel: Channel,
): Promise<ChannelRootRow | null> =>
  (await db.get<ChannelRootRow>(`SELECT * FROM channel_roots WHERE channel = ?`, channel)) ?? null;

export const listChannelRoots = async (db: SqliteExecutor): Promise<ChannelRootRow[]> =>
  db.all<ChannelRootRow>(`SELECT * FROM channel_roots ORDER BY created_at ASC`);

export const upsertChannelRoot = async (
  db: SqliteExecutor,
  input: {
    channel: Channel;
    conversationId: number;
    taskId: string;
    runId: string;
  },
  now: number,
): Promise<ChannelRootRow> => {
  await db.run(
    `INSERT INTO channel_roots (channel, conversation_id, task_id, run_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       task_id = excluded.task_id,
       run_id = excluded.run_id,
       updated_at = excluded.updated_at`,
    input.channel,
    input.conversationId,
    input.taskId,
    input.runId,
    now,
    now,
  );
  return (await getChannelRoot(db, input.channel))!;
};

/* ---------------------------------------------------------------- */
/* Task Triggers (unified `once` / `cron` / system rhythms)          */
/* ---------------------------------------------------------------- */

export const computeTriggerNextFireAt = (
  input: {
    triggerKind: TriggerKind;
    cronExpr?: string | null;
    fireAt?: number | null;
    timezone: string;
    enabled: boolean;
  },
  fromMs: number,
): number | null => {
  if (!input.enabled) return null;
  if (input.triggerKind === "once") {
    return typeof input.fireAt === "number" ? input.fireAt : null;
  }
  if (!input.cronExpr?.trim()) return null;
  return nextRunAt(input.cronExpr.trim(), new Date(fromMs), input.timezone || "Asia/Shanghai");
};

export const createTriggerRow = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    taskId: string;
    triggerKind: TriggerKind;
    cronExpr?: string | null;
    fireAt?: number | null;
    timezone?: string;
    targetChannel?: Channel;
    enabled?: boolean;
    overlapPolicy?: OverlapPolicy;
    misfireGraceMs?: number;
    nextFireAt?: number | null;
  },
  now: number,
): Promise<TaskTriggerRow> => {
  const id = input.id ?? newId("trg");
  const timezone = input.timezone?.trim() || "Asia/Shanghai";
  const enabled = input.enabled ?? true;
  const cronExpr = input.cronExpr?.trim() || null;
  const fireAt = input.fireAt ?? null;
  const nextFire =
    input.nextFireAt !== undefined
      ? input.nextFireAt
      : computeTriggerNextFireAt(
          { triggerKind: input.triggerKind, cronExpr, fireAt, timezone, enabled },
          now,
        );

  await db.run(
    `INSERT INTO task_triggers
      (id, task_id, trigger_kind, cron_expr, fire_at, timezone, target_channel,
       enabled, overlap_policy, misfire_grace_ms, next_fire_at, last_fired_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    id,
    input.taskId,
    input.triggerKind,
    cronExpr,
    fireAt,
    timezone,
    input.targetChannel ?? "web",
    enabled ? 1 : 0,
    input.overlapPolicy ?? "skip",
    input.misfireGraceMs ?? DEFAULT_MISFIRE_GRACE_MS,
    nextFire,
    now,
    now,
  );
  return (await getTriggerRow(db, id))!;
};

export const getTriggerRow = async (
  db: SqliteExecutor,
  id: string,
): Promise<TaskTriggerRow | null> =>
  (await db.get<TaskTriggerRow>(`SELECT * FROM task_triggers WHERE id = ?`, id)) ?? null;

export const listTriggersForTask = async (
  db: SqliteExecutor,
  taskId: string,
): Promise<TaskTriggerRow[]> =>
  db.all<TaskTriggerRow>(
    `SELECT * FROM task_triggers WHERE task_id = ? ORDER BY created_at ASC, id ASC`,
    taskId,
  );

export const listTriggersByTaskMap = async (
  db: SqliteExecutor,
): Promise<Map<string, TaskTriggerRow[]>> => {
  const rows = await db.all<TaskTriggerRow>(
    `SELECT * FROM task_triggers ORDER BY created_at ASC, id ASC`,
  );
  const map = new Map<string, TaskTriggerRow[]>();
  for (const row of rows) {
    const list = map.get(row.task_id) ?? [];
    list.push(row);
    map.set(row.task_id, list);
  }
  return map;
};

export const listAllTriggers = async (
  db: SqliteExecutor,
  filter: { enabled?: boolean; kind?: TriggerKind; limit?: number } = {},
): Promise<TaskTriggerRow[]> => {
  const clauses: string[] = [];
  const params: SqliteValue[] = [];
  if (filter.enabled !== undefined) {
    clauses.push("enabled = ?");
    params.push(filter.enabled ? 1 : 0);
  }
  if (filter.kind) {
    clauses.push("trigger_kind = ?");
    params.push(filter.kind);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = filter.limit ?? 100;
  params.push(limit);
  return db.all<TaskTriggerRow>(
    `SELECT * FROM task_triggers ${where}
      ORDER BY CASE WHEN next_fire_at IS NULL THEN 1 ELSE 0 END, next_fire_at ASC, updated_at DESC
      LIMIT ?`,
    ...params,
  );
};

export const updateTriggerRow = async (
  db: SqliteExecutor,
  id: string,
  patch: {
    triggerKind?: TriggerKind;
    cronExpr?: string | null;
    fireAt?: number | null;
    timezone?: string;
    targetChannel?: Channel;
    enabled?: boolean;
    overlapPolicy?: OverlapPolicy;
    misfireGraceMs?: number;
    nextFireAt?: number | null;
  },
  now: number,
): Promise<TaskTriggerRow | null> => {
  const existing = await getTriggerRow(db, id);
  if (!existing) return null;
  const triggerKind = patch.triggerKind ?? existing.trigger_kind;
  const cronExpr =
    patch.cronExpr !== undefined ? patch.cronExpr?.trim() || null : existing.cron_expr;
  const fireAt = patch.fireAt !== undefined ? patch.fireAt : existing.fire_at;
  const timezone = patch.timezone?.trim() || existing.timezone || "Asia/Shanghai";
  const targetChannel = patch.targetChannel ?? existing.target_channel;
  const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled === 1;
  const overlapPolicy = patch.overlapPolicy ?? existing.overlap_policy;
  const misfireGraceMs = patch.misfireGraceMs ?? existing.misfire_grace_ms;
  const shouldRecompute =
    patch.nextFireAt === undefined &&
    (patch.triggerKind !== undefined ||
      patch.cronExpr !== undefined ||
      patch.fireAt !== undefined ||
      patch.timezone !== undefined ||
      patch.enabled !== undefined);
  const nextFireAt =
    patch.nextFireAt !== undefined
      ? patch.nextFireAt
      : shouldRecompute
        ? computeTriggerNextFireAt({ triggerKind, cronExpr, fireAt, timezone, enabled }, now)
        : existing.next_fire_at;

  await db.run(
    `UPDATE task_triggers
        SET trigger_kind = ?, cron_expr = ?, fire_at = ?, timezone = ?, target_channel = ?,
            enabled = ?, overlap_policy = ?, misfire_grace_ms = ?, next_fire_at = ?, updated_at = ?
      WHERE id = ?`,
    triggerKind,
    cronExpr,
    fireAt,
    timezone,
    targetChannel,
    enabled ? 1 : 0,
    overlapPolicy,
    misfireGraceMs,
    nextFireAt,
    now,
    id,
  );
  // Firing a once also clears enabled. Persist an explicit pause separately on the
  // queued run, even when the user pauses in the same millisecond as the fire.
  if (patch.enabled === false && existing.trigger_kind === "once") {
    const pending = await db.all<{ id: string }>(
      "SELECT id FROM task_runs WHERE trigger_id = ? AND status = 'queued'",
      id,
    );
    for (const run of pending) await markTaskRunSkipped(db, run.id, "trigger_disabled", now);
  }
  return getTriggerRow(db, id);
};

export const deleteTriggerRow = async (db: SqliteExecutor, id: string): Promise<boolean> =>
  (await db.runCounted(`DELETE FROM task_triggers WHERE id = ?`, id)) > 0;

export const dueTriggers = async (db: SqliteExecutor, now: number): Promise<TaskTriggerRow[]> =>
  db.all<TaskTriggerRow>(
    `SELECT * FROM task_triggers
      WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ?
      ORDER BY next_fire_at ASC`,
    now,
  );

/** Within the caller's transaction, fold schedules across ticks and scheduler restarts.
 * Rank the whole pending set before applying any FIFO page or concurrency limit. */
export const collapseQueuedTriggerRuns = async (
  db: SqliteExecutor,
  now: number,
  triggerId?: string,
): Promise<void> => {
  const older = await db.all<{ id: string }>(
    `SELECT id FROM (
       SELECT id, ROW_NUMBER() OVER (
         PARTITION BY trigger_id ORDER BY planned_at DESC, started_at DESC, id DESC
       ) AS position
       FROM task_runs
       WHERE status = 'queued' AND session_kind IN ('task', 'dreaming')
         AND trigger_id IS NOT NULL ${triggerId === undefined ? "" : "AND trigger_id = ?"}
     ) WHERE position > 1`,
    ...(triggerId === undefined ? [] : [triggerId]),
  );
  for (const run of older) await markTaskRunSkipped(db, run.id, "superseded", now);
};

export const nextTriggerFireAt = async (db: SqliteExecutor): Promise<number | null> => {
  const row = await db.get<{ next: number | null }>(
    `SELECT MIN(next_fire_at) AS next FROM task_triggers
      WHERE enabled = 1 AND next_fire_at IS NOT NULL`,
  );
  return row?.next ?? null;
};

export const advanceTriggerAfterFire = async (
  db: SqliteExecutor,
  id: string,
  nextFireAt: number | null,
  firedAt: number,
  disableOnce: boolean,
): Promise<void> => {
  if (disableOnce) {
    await db.run(
      `UPDATE task_triggers
          SET enabled = 0, next_fire_at = NULL, last_fired_at = ?, updated_at = ?
        WHERE id = ?`,
      firedAt,
      firedAt,
      id,
    );
    return;
  }
  await db.run(
    `UPDATE task_triggers
        SET next_fire_at = ?, last_fired_at = ?, updated_at = ?
      WHERE id = ? AND enabled = 1`,
    nextFireAt,
    firedAt,
    firedAt,
    id,
  );
};

/** Keeps the task's legacy denormalized schedule columns aligned with its triggers. */
export const syncTaskScheduleSummary = async (
  db: SqliteExecutor,
  taskId: string,
  now: number,
): Promise<void> => {
  const triggers = await listTriggersForTask(db, taskId);
  if (triggers.length === 0) {
    await db.run(
      `UPDATE tasks
          SET crons_json = '[]', next_run_at = NULL,
              schedule_status = CASE WHEN kind = 'routine' THEN 'ended' ELSE NULL END,
              updated_at = MAX(updated_at, ?)
        WHERE id = ?`,
      now,
      taskId,
    );
    return;
  }
  const crons = triggers.map((t) => t.cron_expr).filter((c): c is string => Boolean(c));
  const enabledTriggers = triggers.filter((t) => t.enabled === 1);
  const nextCandidates = enabledTriggers
    .map((t) => t.next_fire_at)
    .filter((v): v is number => v !== null);
  const nextRun = nextCandidates.length > 0 ? Math.min(...nextCandidates) : null;
  const allOnceDisabled =
    enabledTriggers.length === 0 && triggers.every((t) => t.trigger_kind === "once");
  const scheduleStatus =
    enabledTriggers.length > 0 ? "active" : allOnceDisabled ? "ended" : "paused";
  const primary = triggers[0]!;
  await db.run(
    `UPDATE tasks
        SET crons_json = ?, timezone = ?, once = ?,
            schedule_status = ?, next_run_at = ?,
            updated_at = MAX(updated_at, ?)
      WHERE id = ?`,
    JSON.stringify(crons),
    primary.timezone,
    triggers.every((t) => t.trigger_kind === "once") ? 1 : 0,
    scheduleStatus,
    nextRun,
    now,
    taskId,
  );
};

/** Atomically syncs system rhythm triggers when bot_profile times or timezone change. */
export const syncSystemRhythmTriggers = async (
  db: SqliteExecutor,
  bot: Pick<Bot, "briefing_time" | "evening_briefing_time" | "timezone">,
  now: number,
): Promise<void> => {
  const timezone = bot.timezone?.trim() || "Asia/Shanghai";
  const updates: ReadonlyArray<{
    taskId: string;
    triggerId: string;
    cronExpr?: string;
    times?: string[];
  }> = [
    {
      taskId: "sys_morning_briefing",
      triggerId: "trg_sys_morning_briefing",
      cronExpr: cronForTime(bot.briefing_time, 7, 30),
      times: [bot.briefing_time],
    },
    {
      taskId: "sys_evening_briefing",
      triggerId: "trg_sys_evening_briefing",
      cronExpr: cronForTime(bot.evening_briefing_time, 21, 0),
      times: [bot.evening_briefing_time],
    },
    {
      taskId: "sys_companion_diary",
      triggerId: "trg_sys_companion_diary",
    },
    {
      taskId: "sys_dreaming",
      triggerId: "trg_sys_dreaming",
    },
  ];

  for (const item of updates) {
    const existing = await getTriggerRow(db, item.triggerId);
    if (!existing) continue;
    const cronExpr = item.cronExpr ?? existing.cron_expr;
    const nextFireAt =
      existing.enabled === 1 && cronExpr ? nextRunAt(cronExpr, new Date(now), timezone) : null;
    await db.run(
      `UPDATE task_triggers
          SET cron_expr = ?, timezone = ?, next_fire_at = ?, updated_at = ?
        WHERE id = ?`,
      cronExpr,
      timezone,
      nextFireAt,
      now,
      item.triggerId,
    );
    await db.run(
      `UPDATE tasks
          SET crons_json = COALESCE(?, crons_json),
              times_json = COALESCE(?, times_json),
              timezone = ?,
              next_run_at = ?,
              updated_at = MAX(updated_at, ?)
        WHERE id = ?`,
      cronExpr ? JSON.stringify([cronExpr]) : null,
      item.times ? JSON.stringify(item.times) : null,
      timezone,
      nextFireAt,
      now,
      item.taskId,
    );
  }
};
