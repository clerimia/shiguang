import type {
  ArtifactRef,
  Channel,
  MachineRole,
  RunConclusion,
  ScheduleStatus,
  Task,
  TaskEffort,
  TaskKind,
  TaskRunStatus,
  TaskSource,
  TaskStatus,
  TaskTrigger,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { nextRunAt } from "../../lib/cron";
import {
  encodeArtifactRefs,
  normalizeChannel,
  normalizeEffort,
  parseJson,
  readArtifactRefs,
} from "../../domains/task/task-helpers";
import type { SqliteExecutor } from "../sqlite";

export interface TaskRow {
  id: string;
  kind: TaskKind;
  title: string;
  prompt: string;
  status: TaskStatus;
  source: TaskSource;
  source_channel: Channel;
  origin_channel: Channel;
  target_channel: Channel;
  effort: TaskEffort;
  is_system: number;
  expected_outputs_json: string;
  crons_json: string;
  times_json: string;
  timezone: string;
  schedule_status: ScheduleStatus | null;
  once: number;
  next_run_at: number | null;
  latest_run_id: string | null;
  latest_conclusion_json: string | null;
  turn_id: string | null;
  origin_message_id: string | null;
  source_moment_ids_json: string;
  source_artifact_refs_json: string;
  authorized_machine_id: string | null;
  authorized_machine_role: MachineRole | null;
  memory_import_path: string | null;
  memory_import_attachment_refs_json: string;
  completed_at: number | null;
  seen_at: number | null;
  created_at: number;
  updated_at: number;
}

export const isMemoryImportBindingValid = (input: {
  binding: { path: string; refs: string[] };
  note: { path: string; content: string } | null;
  originalPresent: boolean;
}): boolean => {
  if (!input.note || !input.originalPresent || input.note.path !== input.binding.path) return false;
  if (input.binding.refs.length === 0) return false;
  const expected = new Set(
    input.binding.refs.filter((ref) => typeof ref === "string" && ref.length > 0),
  );
  const linked = new Set(
    [...input.note.content.matchAll(/\]\(\/api\/media\/([^\s)]+)\)/g)].map((match) => match[1]),
  );
  return (
    expected.size === input.binding.refs.length &&
    linked.size === expected.size &&
    [...expected].every((ref) => linked.has(ref))
  );
};

export const statusSummary = (status: TaskStatus | TaskRunStatus): string => {
  switch (status) {
    case "scheduled":
      return "等待定时触发";
    case "queued":
      return "等待执行";
    case "running":
      return "正在推进";
    case "waiting":
      return "等待你的确认";
    case "done":
      return "已完成";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已中止";
    case "skipped":
      return "已跳过";
  }
};

export const mapTask = (row: TaskRow, triggers: TaskTrigger[] = []): Task => {
  const conclusion = parseJson<RunConclusion | null>(row.latest_conclusion_json, null);
  const hasUnseen =
    Boolean(conclusion) && row.completed_at !== null && row.completed_at > (row.seen_at ?? 0);
  const crons = parseJson<string[]>(row.crons_json, []);
  const times = parseJson<string[]>(row.times_json, []);
  const expectedOutputs = parseJson<string[]>(row.expected_outputs_json, []);
  const enabledTrigger = triggers.find((t) => t.enabled && t.next_fire_at !== null);
  const nextRunIso = enabledTrigger?.next_fire_at ?? toIso(row.next_run_at);
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    source: row.source,
    source_artifact_refs: readArtifactRefs(row.source_artifact_refs_json),
    authorized_machine_id: row.authorized_machine_id,
    source_channel: normalizeChannel(row.source_channel),
    origin_channel: normalizeChannel(row.origin_channel ?? row.source_channel),
    target_channel: normalizeChannel(row.target_channel ?? row.source_channel),
    effort: normalizeEffort(row.effort),
    is_system: row.is_system === 1,
    expected_outputs: expectedOutputs,
    triggers,
    schedule:
      row.kind === "routine" || triggers.length > 0
        ? {
            crons:
              crons.length > 0
                ? crons
                : triggers.map((t) => t.cron_expr).filter((c): c is string => Boolean(c)),
            times,
            timezone: row.timezone || triggers[0]?.timezone || "Asia/Shanghai",
            status: row.schedule_status ?? (triggers.some((t) => t.enabled) ? "active" : "paused"),
            once:
              row.once === 1 ||
              (triggers.length > 0 && triggers.every((t) => t.trigger_kind === "once")),
            next_run_at: nextRunIso,
          }
        : null,
    latest_run_id: row.latest_run_id,
    latest_conclusion: conclusion,
    turn_id: row.turn_id,
    origin_message_id: row.origin_message_id,
    has_unseen_result: hasUnseen,
    created_at: toIso(row.created_at)!,
    updated_at: toIso(row.updated_at)!,
  };
};

export const earliestRunAt = (crons: string[], from: Date, timezone: string): number | null => {
  const candidates = crons
    .map((expression) => nextRunAt(expression, from, timezone))
    .filter((value): value is number => value !== null);
  return candidates.length > 0 ? Math.min(...candidates) : null;
};

/* ---------------------------------------------------------------- */
/* Tasks CRUD                                                        */
/* ---------------------------------------------------------------- */

/** Internal anchor task rows backing Channel roots (never exposed in /api/tasks). */
export const INTERNAL_ANCHOR_TASK_IDS = [
  "main",
  "main:web",
  "main:feishu",
  "sys_routine_setup",
] as const;

export const SYSTEM_RHYTHM_TASK_IDS = [
  "sys_morning_briefing",
  "sys_evening_briefing",
  "sys_companion_diary",
  "sys_dreaming",
] as const;

export const createTaskRow = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    kind: TaskKind;
    title: string;
    prompt: string;
    status?: TaskStatus;
    source?: TaskSource;
    sourceChannel?: Channel;
    originChannel?: Channel;
    targetChannel?: Channel;
    effort?: TaskEffort;
    isSystem?: boolean;
    expectedOutputs?: string[];
    crons?: string[];
    times?: string[];
    timezone?: string;
    scheduleStatus?: ScheduleStatus | null;
    once?: boolean;
    nextRunAt?: number | null;
    turnId?: string | null;
    originMessageId?: string | null;
    sourceMomentIds?: string[];
    sourceArtifactRefs?: ArtifactRef[];
    authorizedMachineId?: string | null;
    memoryImportPath?: string | null;
    memoryImportAttachmentRefs?: string[];
  },
  now: number,
): Promise<TaskRow> => {
  const id = input.id ?? newId(input.kind === "routine" ? "rtn" : "task");
  const tz = input.timezone ?? "Asia/Shanghai";
  const crons = input.crons ?? [];
  const times = input.times ?? [];
  const sourceChannel = input.sourceChannel ?? input.originChannel ?? "web";
  const originChannel = input.originChannel ?? sourceChannel;
  const targetChannel = input.targetChannel ?? originChannel;
  const scheduleStatus: ScheduleStatus | null =
    input.kind === "routine" ? (input.scheduleStatus ?? "active") : null;
  const nextRun =
    input.nextRunAt !== undefined
      ? input.nextRunAt
      : input.kind === "routine" && scheduleStatus === "active"
        ? earliestRunAt(crons, new Date(now), tz)
        : null;
  const status: TaskStatus = input.status ?? (input.kind === "routine" ? "scheduled" : "queued");

  await db.run(
    `INSERT INTO tasks
      (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel,
       effort, is_system, expected_outputs_json, crons_json, times_json, timezone,
       schedule_status, once, next_run_at, latest_run_id, latest_conclusion_json,
       turn_id, origin_message_id, source_moment_ids_json,
       source_artifact_refs_json, authorized_machine_id, authorized_machine_role, memory_import_path,
       memory_import_attachment_refs_json, completed_at, seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, (SELECT role FROM machine_nodes WHERE id=?), ?, ?, NULL, NULL, ?, ?)`,
    id,
    input.kind,
    input.title,
    input.prompt,
    status,
    input.source ?? (input.kind === "routine" ? "routine_schedule" : "user_request"),
    sourceChannel,
    originChannel,
    targetChannel,
    input.effort ?? "medium",
    input.isSystem ? 1 : 0,
    JSON.stringify(input.expectedOutputs ?? []),
    JSON.stringify(crons),
    JSON.stringify(times),
    tz,
    scheduleStatus,
    input.once ? 1 : 0,
    nextRun,
    input.turnId ?? null,
    input.originMessageId ?? null,
    JSON.stringify(input.sourceMomentIds ?? []),
    encodeArtifactRefs(input.sourceArtifactRefs ?? []),
    input.authorizedMachineId ?? null,
    input.authorizedMachineId ?? null,
    input.memoryImportPath ?? null,
    JSON.stringify(input.memoryImportAttachmentRefs ?? []),
    now,
    now,
  );
  return (await getTaskRow(db, id))!;
};

export const getTaskRow = async (db: SqliteExecutor, id: string): Promise<TaskRow | null> =>
  (await db.get<TaskRow>(`SELECT * FROM tasks WHERE id = ?`, id)) ?? null;

export const updateTaskRow = async (
  db: SqliteExecutor,
  id: string,
  patch: {
    title?: string;
    prompt?: string;
    effort?: TaskEffort;
    target_channel?: Channel;
    crons?: string[];
    times?: string[];
    timezone?: string;
    schedule_status?: ScheduleStatus;
    once?: boolean;
    authorized_machine_id?: string | null;
    source_artifact_refs?: ArtifactRef[];
  },
  now: number,
): Promise<TaskRow | null> => {
  const existing = await getTaskRow(db, id);
  if (!existing) return null;
  const crons = patch.crons ?? parseJson<string[]>(existing.crons_json, []);
  const times = patch.times ?? parseJson<string[]>(existing.times_json, []);
  const timezone = patch.timezone ?? existing.timezone;
  const effort = patch.effort ?? normalizeEffort(existing.effort);
  const targetChannel = patch.target_channel ?? normalizeChannel(existing.target_channel);
  const scheduleStatus =
    existing.kind === "routine"
      ? (patch.schedule_status ?? existing.schedule_status ?? "active")
      : null;
  const nextRun =
    existing.kind === "routine" && scheduleStatus === "active"
      ? crons.length > 0
        ? earliestRunAt(crons, new Date(now), timezone)
        : existing.next_run_at
      : null;

  await db.run(
    `UPDATE tasks
        SET title = ?, prompt = ?, effort = ?, target_channel = ?, crons_json = ?, times_json = ?,
            timezone = ?, schedule_status = ?, once = ?, next_run_at = ?, authorized_machine_id = ?,
            authorized_machine_role = CASE WHEN ? THEN (SELECT role FROM machine_nodes WHERE id=?) ELSE authorized_machine_role END,
            source_artifact_refs_json = ?, updated_at = ?
      WHERE id = ?`,
    patch.title ?? existing.title,
    patch.prompt ?? existing.prompt,
    effort,
    targetChannel,
    JSON.stringify(crons),
    JSON.stringify(times),
    timezone,
    scheduleStatus,
    (patch.once ?? existing.once === 1) ? 1 : 0,
    nextRun,
    patch.authorized_machine_id !== undefined
      ? patch.authorized_machine_id
      : existing.authorized_machine_id,
    patch.authorized_machine_id === undefined ? 0 : 1,
    patch.authorized_machine_id ?? null,
    patch.source_artifact_refs === undefined
      ? existing.source_artifact_refs_json
      : encodeArtifactRefs(patch.source_artifact_refs),
    now,
    id,
  );
  return getTaskRow(db, id);
};

export const updateTaskTargetChannel = async (
  db: SqliteExecutor,
  taskId: string,
  channel: Channel,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE tasks SET target_channel = ?, updated_at = MAX(updated_at, ?) WHERE id = ?`,
    channel,
    now,
    taskId,
  );
};

export const deleteTaskRow = async (
  db: SqliteExecutor,
  id: string,
  _now?: number,
): Promise<boolean> => {
  const changed = await db.runCounted(`DELETE FROM tasks WHERE id = ? AND is_system = 0`, id);
  return changed > 0;
};

export const markTaskSeen = async (db: SqliteExecutor, id: string, now: number): Promise<void> => {
  await db.run(`UPDATE tasks SET seen_at = ? WHERE id = ?`, now, id);
  await db.run(`UPDATE task_runs SET seen_at = ? WHERE task_id = ?`, now, id);
};

/** Ensures internal anchor tasks exist for channel_root runs. */
export const ensureSystemTaskRow = async (
  db: SqliteExecutor,
  id: string,
  title: string,
  source: TaskSource,
  now: number,
  options: { channel?: Channel; isSystem?: boolean } = {},
): Promise<void> => {
  const channel = options.channel ?? "web";
  await db.run(
    `INSERT OR IGNORE INTO tasks
      (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel,
       effort, is_system, expected_outputs_json, crons_json, times_json, timezone,
       schedule_status, once, next_run_at, latest_run_id, latest_conclusion_json,
       turn_id, origin_message_id, source_moment_ids_json, source_artifact_refs_json,
       completed_at, seen_at, created_at, updated_at)
     VALUES (?, 'one_off', ?, '', 'running', ?, ?, ?, ?, 'medium', ?, '[]', '[]', '[]', 'Asia/Shanghai',
       NULL, 0, NULL, NULL, NULL, NULL, NULL, '[]', '[]', NULL, NULL, ?, ?)`,
    id,
    title,
    source,
    channel,
    channel,
    channel,
    options.isSystem ? 1 : 0,
    now,
    now,
  );
};

export const listUnacknowledgedCompletedTasks = async (
  db: SqliteExecutor,
  channel: Channel,
  limit = 8,
): Promise<
  Array<{
    id: string;
    title: string;
    status: TaskStatus;
    origin_channel: Channel;
    target_channel: Channel;
    summary: string;
  }>
> => {
  const placeholders = INTERNAL_ANCHOR_TASK_IDS.map(() => "?").join(", ");
  const rows = await db.all<TaskRow>(
    `SELECT t.* FROM tasks t
      INNER JOIN task_runs r ON r.id = t.latest_run_id
      WHERE t.id NOT IN (${placeholders})
        AND t.is_system = 0
        AND r.session_kind = 'task'
        AND r.status IN ('done','failed','cancelled')
        AND r.target_channel = ?
        AND (r.callback_delivered = 0 OR t.seen_at IS NULL)
      ORDER BY COALESCE(r.completed_at, t.updated_at) DESC
      LIMIT ?`,
    ...INTERNAL_ANCHOR_TASK_IDS,
    channel,
    limit,
  );
  return rows.map((row) => {
    const conclusion = parseJson<RunConclusion | null>(row.latest_conclusion_json, null);
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      origin_channel: normalizeChannel(row.origin_channel ?? row.source_channel),
      target_channel: normalizeChannel(row.target_channel ?? row.source_channel),
      summary: conclusion?.summary ?? statusSummary(row.status),
    };
  });
};

export const startTurn = async (
  db: SqliteExecutor,
  taskId: string,
  turnId: string,
  originMessageId: string | null,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE tasks SET turn_id = ?, origin_message_id = ?, updated_at = ? WHERE id = ?`,
    turnId,
    originMessageId,
    now,
    taskId,
  );
};

// Transitional re-exports for existing task-domain consumers and tests.
export {
  cancelActiveTaskRuns,
  claimQueuedTaskRun,
  countActiveTasks,
  countRunningTaskRuns,
  createTaskRunRow,
  enqueueTaskRunIdempotent,
  getTaskRunByConversationId,
  getTaskRunRow,
  hasActiveRunForTask,
  latestDreamingRunIds,
  listQueuedTaskRuns,
  listRunIdByConversationMap,
  listRunTraces,
  listTaskRunRows,
  mapTaskRun,
  markTaskRunCallbackDelivered,
  markTaskRunSkipped,
  recordRunConclusion,
  reopenTaskRun,
  reopenWaitingRun,
  setTaskRunConversationId,
  updateTaskRunStatus,
  type TaskRunRow,
} from "../../domains/task/task-runs.repo";
