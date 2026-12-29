import type {
  ArtifactRef,
  MachineRole,
  Channel,
  RunConclusion,
  RunOutcome,
  RunTrace,
  ScheduleStatus,
  SessionKind,
  Task,
  TaskEffort,
  TaskKind,
  TaskRun,
  TaskRunStatus,
  TaskSource,
  TaskStatus,
  TaskTrigger,
  TriggerType,
} from "@shiguang/shared";
import { artifactRefsSchema, newId, toIso } from "@shiguang/shared";
import { nextRunAt } from "../../lib/cron";
import type { SqliteExecutor, SqliteValue } from "../sqlite";
import { listTriggersByTaskMap, listTriggersForTask, mapTaskTrigger } from "./triggers";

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

export interface TaskRunRow {
  id: string;
  task_id: string;
  trigger_id: string | null;
  dedupe_key: string | null;
  session_kind: SessionKind;
  conversation_id: number | null;
  status: TaskRunStatus;
  trigger_type: TriggerType;
  trigger_source: string;
  source_channel: Channel;
  target_channel: Channel;
  authorized_machine_id: string | null;
  authorized_machine_role: MachineRole | null;
  memory_import_path: string | null;
  memory_import_attachment_refs_json: string;
  prior_artifact_refs_json: string;
  artifact_refs_json: string;
  published_artifact_refs_json: string;
  planned_at: number | null;
  skip_reason: string | null;
  notified: number;
  callback_delivered: number;
  turn_id: string | null;
  origin_message_id: string | null;
  conclusion_json: string | null;
  started_at: number;
  completed_at: number | null;
  seen_at: number | null;
  updated_at: number;
}

interface TraceRow {
  id: string;
  session_id: string;
  task_id: string | null;
  run_id: string | null;
  trigger_source: string;
  batched_event_count: number;
  steps_count: number;
  duration_ms: number;
  tokens_used: number;
  outcome: RunOutcome;
  production_kind: string | null;
  created_at: number;
}

const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const readArtifactRefs = (raw: string): ArtifactRef[] => artifactRefsSchema.parse(JSON.parse(raw));

const encodeArtifactRefs = (refs: ArtifactRef[]): string =>
  JSON.stringify(artifactRefsSchema.parse(refs));
const normalizeChannel = (value: string | null | undefined): Channel =>
  value === "feishu" ? "feishu" : "web";

const normalizeEffort = (value: string | null | undefined): TaskEffort =>
  value === "low" || value === "high" ? value : "medium";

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

export const mapTaskRun = (row: TaskRunRow, artifactRefs?: ArtifactRef[]): TaskRun => {
  const conclusion = parseJson<RunConclusion | null>(row.conclusion_json, null);
  const hasUnseen =
    Boolean(conclusion) && row.completed_at !== null && row.completed_at > (row.seen_at ?? 0);
  return {
    id: row.id,
    task_id: row.task_id,
    conversation_id: row.conversation_id,
    status: row.status,
    trigger_type: row.trigger_type,
    trigger_source: row.trigger_source,
    source_channel: normalizeChannel(row.source_channel),
    turn_id: row.turn_id,
    origin_message_id: row.origin_message_id,
    conclusion,
    artifact_refs: artifactRefs ?? readArtifactRefs(row.artifact_refs_json),
    prior_artifact_refs: readArtifactRefs(row.prior_artifact_refs_json),
    authorized_machine_id: row.authorized_machine_id,
    memory_import_path: row.memory_import_path,
    has_unseen_result: hasUnseen,
    started_at: toIso(row.started_at)!,
    completed_at: toIso(row.completed_at),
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

export const getTask = async (db: SqliteExecutor, id: string): Promise<Task | null> => {
  const row = await getTaskRow(db, id);
  if (!row) return null;
  const triggers = (await listTriggersForTask(db, id)).map(mapTaskTrigger);
  return mapTask(row, triggers);
};

export const listTasks = async (
  db: SqliteExecutor,
  filter: { kind?: TaskKind; status?: TaskStatus; source?: TaskSource; query?: string } = {},
): Promise<Task[]> => {
  const placeholders = INTERNAL_ANCHOR_TASK_IDS.map(() => "?").join(", ");
  const clauses: string[] = [`id NOT IN (${placeholders})`];
  const params: SqliteValue[] = [...INTERNAL_ANCHOR_TASK_IDS];
  if (filter.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.source) {
    clauses.push("source = ?");
    params.push(filter.source);
  }
  if (filter.query?.trim()) {
    const like = `%${filter.query.trim().replaceAll(/[%_\\]/g, "\\$&")}%`;
    clauses.push(`(title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\')`);
    params.push(like, like);
  }
  const [rows, triggerMap] = await Promise.all([
    db.all<TaskRow>(
      `SELECT * FROM tasks WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, created_at DESC`,
      ...params,
    ),
    listTriggersByTaskMap(db),
  ]);
  return rows.map((row) => mapTask(row, (triggerMap.get(row.id) ?? []).map(mapTaskTrigger)));
};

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
): Promise<Task | null> => {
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
  return getTask(db, id);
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

const ACTIVE_TASK_RUN = `session_kind = 'task' AND status IN ('queued','running','waiting')`;

export const countActiveTasks = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(DISTINCT task_id) AS count FROM task_runs WHERE ${ACTIVE_TASK_RUN}`,
  );
  return Number(row?.count ?? 0);
};

/** Counts only actively executing (`running`) background task runs — parked `waiting` runs do not hold a slot. */
export const countRunningTaskRuns = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM task_runs WHERE session_kind = 'task' AND status = 'running'`,
  );
  return Number(row?.count ?? 0);
};

export const hasActiveRunForTask = async (
  db: SqliteExecutor,
  taskId: string,
  excludeRunId?: string,
): Promise<boolean> => {
  const row = excludeRunId
    ? await db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM task_runs
          WHERE task_id = ? AND session_kind IN ('task','dreaming')
            AND status IN ('running','waiting') AND id <> ?`,
        taskId,
        excludeRunId,
      )
    : await db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM task_runs
          WHERE task_id = ? AND session_kind IN ('task','dreaming')
            AND status IN ('running','waiting')`,
        taskId,
      );
  return Number(row?.count ?? 0) > 0;
};

export const listQueuedTaskRuns = async (db: SqliteExecutor, limit = 20): Promise<TaskRunRow[]> =>
  db.all<TaskRunRow>(
    `SELECT * FROM task_runs
      WHERE status = 'queued' AND session_kind IN ('task','dreaming')
      ORDER BY COALESCE(planned_at, started_at) ASC, started_at ASC, rowid ASC
      LIMIT ?`,
    limit,
  );

export const claimQueuedTaskRun = async (
  db: SqliteExecutor,
  runId: string,
  now: number,
): Promise<boolean> => {
  const changed = await db.runCounted(
    `UPDATE task_runs SET status = 'running', updated_at = ?
      WHERE id = ? AND status = 'queued'`,
    now,
    runId,
  );
  if (changed > 0) await projectTaskRun(db, runId);
  return changed > 0;
};

/* ---------------------------------------------------------------- */
/* TaskRuns (each Run = 1 isolated pi-durable Conversation)          */
/* ---------------------------------------------------------------- */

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

// A run retains its exact authorization even if the owner edits the routine later.
const runBinding = async (db: SqliteExecutor, task: TaskRow | null, id?: string | null) => {
  const explicit = id ?? task?.authorized_machine_id;
  if (explicit)
    return {
      id: explicit,
      role: task?.authorized_machine_id === explicit ? task.authorized_machine_role : null,
    };
  if (task?.source === "memory_import") return null;
  return db.get<{ id: string; role: string }>(
    "SELECT id,role FROM machine_nodes WHERE role='primary' AND enabled=1 LIMIT 1",
  );
};

const completionTime = (status: TaskRunStatus, now: number): number | null =>
  status === "done" || status === "failed" || status === "cancelled" || status === "skipped"
    ? now
    : null;

/** Older executions keep their history but cannot change the latest Task snapshot. */
const projectTaskRun = async (db: SqliteExecutor, runId: string): Promise<void> => {
  await db.run(
    `UPDATE tasks SET status = r.status, latest_conclusion_json = r.conclusion_json,
                      completed_at = r.completed_at, updated_at = MAX(tasks.updated_at, r.updated_at)
       FROM task_runs AS r
      WHERE r.id = ? AND r.session_kind = 'task'
        AND tasks.id = r.task_id AND tasks.latest_run_id = r.id`,
    runId,
  );
};

export const createTaskRunRow = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    taskId: string;
    triggerId?: string | null;
    dedupeKey?: string | null;
    sessionKind: SessionKind;
    conversationId?: number | null;
    status?: TaskRunStatus;
    triggerType?: TriggerType;
    triggerSource?: string;
    sourceChannel?: Channel;
    targetChannel?: Channel;
    plannedAt?: number | null;
    skipReason?: string | null;
    turnId?: string | null;
    originMessageId?: string | null;
    authorizedMachineId?: string | null;
    memoryImportPath?: string | null;
    memoryImportAttachmentRefs?: string[];
    priorArtifactRefs?: ArtifactRef[];
  },
  now: number,
): Promise<TaskRunRow> => {
  const id = input.id ?? newId(input.sessionKind === "dreaming" ? "dreaming" : "run");
  const status = input.status ?? "running";
  const completedAt = completionTime(status, now);
  const sourceChannel = input.sourceChannel ?? "web";
  const targetChannel = input.targetChannel ?? sourceChannel;
  const task = await getTaskRow(db, input.taskId);
  const binding = await runBinding(db, task, input.authorizedMachineId);
  const memoryImportPath = input.memoryImportPath ?? task?.memory_import_path ?? null;
  const memoryImportAttachmentRefs =
    input.memoryImportAttachmentRefs ??
    parseJson<string[]>(task?.memory_import_attachment_refs_json ?? null, []);
  const priorRefs =
    input.priorArtifactRefs === undefined
      ? (task?.source_artifact_refs_json ?? "[]")
      : encodeArtifactRefs(input.priorArtifactRefs);
  await db.run(
    `INSERT INTO task_runs
      (id, task_id, trigger_id, dedupe_key, session_kind, conversation_id, status,
       trigger_type, trigger_source, source_channel, target_channel, authorized_machine_id,authorized_machine_role,
       memory_import_path, memory_import_attachment_refs_json, prior_artifact_refs_json, planned_at,
       skip_reason, notified, callback_delivered, turn_id, origin_message_id,
       conclusion_json, started_at, completed_at, seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, NULL, ?, ?, NULL, ?)`,
    id,
    input.taskId,
    input.triggerId ?? null,
    input.dedupeKey ?? null,
    input.sessionKind,
    input.conversationId ?? null,
    status,
    input.triggerType ?? "system",
    input.triggerSource ?? "manual",
    sourceChannel,
    targetChannel,
    binding?.id ?? null,
    binding?.role ?? null,
    memoryImportPath,
    JSON.stringify(memoryImportAttachmentRefs),
    priorRefs,
    input.plannedAt ?? null,
    input.skipReason ?? null,
    input.turnId ?? null,
    input.originMessageId ?? null,
    now,
    completedAt,
    now,
  );
  if (status !== "skipped") {
    await db.run(
      `UPDATE tasks SET latest_run_id = ?, status = ?, latest_conclusion_json = NULL,
                        completed_at = ?, seen_at = NULL, updated_at = ? WHERE id = ?`,
      id,
      status,
      completedAt,
      now,
      input.taskId,
    );
  }
  return (await getTaskRunRow(db, id))!;
};

/** Idempotent enqueue by `dedupe_key`. Returns `{ inserted, run }`. */
export const enqueueTaskRunIdempotent = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    taskId: string;
    triggerId?: string | null;
    dedupeKey?: string | null;
    sessionKind?: SessionKind;
    status?: "queued" | "skipped";
    triggerType?: TriggerType;
    triggerSource?: string;
    sourceChannel?: Channel;
    targetChannel?: Channel;
    plannedAt?: number | null;
    skipReason?: string | null;
    turnId?: string | null;
    originMessageId?: string | null;
    authorizedMachineId?: string | null;
    memoryImportPath?: string | null;
    memoryImportAttachmentRefs?: string[];
    priorArtifactRefs?: ArtifactRef[];
  },
  now: number,
): Promise<{ inserted: boolean; run: TaskRunRow }> => {
  const id = input.id ?? newId("run");
  const sessionKind = input.sessionKind ?? "task";
  const status = input.status ?? "queued";
  const sourceChannel = input.sourceChannel ?? "web";
  const targetChannel = input.targetChannel ?? sourceChannel;
  const task = await getTaskRow(db, input.taskId);
  const binding = await runBinding(db, task, input.authorizedMachineId);
  const memoryImportPath = input.memoryImportPath ?? task?.memory_import_path ?? null;
  const memoryImportAttachmentRefs =
    input.memoryImportAttachmentRefs ??
    parseJson<string[]>(task?.memory_import_attachment_refs_json ?? null, []);
  const priorRefs =
    input.priorArtifactRefs === undefined
      ? (task?.source_artifact_refs_json ?? "[]")
      : encodeArtifactRefs(input.priorArtifactRefs);
  const completedAt = completionTime(status, now);
  const changed = await db.runCounted(
    `INSERT OR IGNORE INTO task_runs
      (id, task_id, trigger_id, dedupe_key, session_kind, conversation_id, status,
       trigger_type, trigger_source, source_channel, target_channel, authorized_machine_id,authorized_machine_role,
       memory_import_path, memory_import_attachment_refs_json, prior_artifact_refs_json, planned_at,
       skip_reason, notified, callback_delivered, turn_id, origin_message_id,
       conclusion_json, started_at, completed_at, seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, NULL, ?, ?, NULL, ?)`,
    id,
    input.taskId,
    input.triggerId ?? null,
    input.dedupeKey ?? null,
    sessionKind,
    status,
    input.triggerType ?? "routine_schedule",
    input.triggerSource ?? input.triggerId ?? "scheduler",
    sourceChannel,
    targetChannel,
    binding?.id ?? null,
    binding?.role ?? null,
    memoryImportPath,
    JSON.stringify(memoryImportAttachmentRefs),
    priorRefs,
    input.plannedAt ?? now,
    input.skipReason ?? null,
    input.turnId ?? null,
    input.originMessageId ?? null,
    now,
    completedAt,
    now,
  );
  if (changed === 0 && input.dedupeKey) {
    const existing = await db.get<TaskRunRow>(
      `SELECT * FROM task_runs WHERE dedupe_key = ?`,
      input.dedupeKey,
    );
    if (existing) return { inserted: false, run: existing };
  }
  if (changed > 0 && status === "queued") {
    await db.run(
      `UPDATE tasks SET latest_run_id = ?, status = 'queued', latest_conclusion_json = NULL,
                        completed_at = NULL, seen_at = NULL, updated_at = ? WHERE id = ?`,
      id,
      now,
      input.taskId,
    );
  }
  return { inserted: changed > 0, run: (await getTaskRunRow(db, id))! };
};

export const markTaskRunSkipped = async (
  db: SqliteExecutor,
  runId: string,
  reason: string,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE task_runs
        SET status = 'skipped', skip_reason = ?, completed_at = ?, updated_at = ?
      WHERE id = ? AND status = 'queued'`,
    reason,
    now,
    now,
    runId,
  );
  // Keep task's active/previous status visible when a trigger run is skipped due to overlap.
  await db.run(
    `UPDATE tasks
        SET latest_run_id = COALESCE(
              (SELECT r.id FROM task_runs r
                WHERE r.task_id = tasks.id AND r.session_kind = 'task' AND r.status <> 'skipped'
                ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1),
              latest_run_id
            ),
            status = COALESCE(
              (SELECT r.status FROM task_runs r
                WHERE r.task_id = tasks.id AND r.session_kind = 'task' AND r.status <> 'skipped'
                ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1),
              status
            ),
            updated_at = MAX(updated_at, ?)
      WHERE id = (SELECT task_id FROM task_runs WHERE id = ?)
        AND latest_run_id = ?`,
    now,
    runId,
    runId,
  );
};

export const getTaskRunRow = async (db: SqliteExecutor, id: string): Promise<TaskRunRow | null> =>
  (await db.get<TaskRunRow>(`SELECT * FROM task_runs WHERE id = ?`, id)) ?? null;

export const getTaskRunByConversationId = async (
  db: SqliteExecutor,
  conversationId: number,
): Promise<TaskRunRow | null> =>
  (await db.get<TaskRunRow>(
    `SELECT * FROM task_runs WHERE conversation_id = ? LIMIT 1`,
    conversationId,
  )) ?? null;

export const setTaskRunConversationId = async (
  db: SqliteExecutor,
  runId: string,
  conversationId: number,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE task_runs SET conversation_id = ?, updated_at = ? WHERE id = ?`,
    conversationId,
    now,
    runId,
  );
};

export const listTaskRunRows = async (db: SqliteExecutor, taskId: string): Promise<TaskRunRow[]> =>
  db.all<TaskRunRow>(
    `SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC`,
    taskId,
  );

export const listRunIdByConversationMap = async (
  db: SqliteExecutor,
): Promise<Map<number, string>> => {
  const rows = await db.all<{ id: string; conversation_id: number }>(
    `SELECT id, conversation_id FROM task_runs WHERE conversation_id IS NOT NULL`,
  );
  return new Map(rows.map((r) => [r.conversation_id, r.id]));
};

export const updateTaskRunStatus = async (
  db: SqliteExecutor,
  runId: string,
  status: TaskRunStatus,
  now: number,
): Promise<void> => {
  const changed = await db.runCounted(
    `UPDATE task_runs
        SET status = ?, updated_at = ?, completed_at = ?,
            conclusion_json = CASE WHEN ? = 'running' THEN NULL ELSE conclusion_json END
      WHERE id = ? AND status <> 'cancelled'`,
    status,
    now,
    completionTime(status, now),
    status,
    runId,
  );
  if (changed) await projectTaskRun(db, runId);
};

export const markTaskRunCallbackDelivered = async (
  db: SqliteExecutor,
  runId: string,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE task_runs SET callback_delivered = 1, notified = 1, updated_at = MAX(updated_at, ?)
      WHERE id = ?`,
    now,
    runId,
  );
};

export const cancelActiveTaskRuns = async (
  db: SqliteExecutor,
  taskId: string,
  now: number,
): Promise<TaskRunRow[]> => {
  const runs = await db.all<TaskRunRow>(
    `UPDATE task_runs SET status = 'cancelled', completed_at = ?, updated_at = ?
      WHERE task_id = ? AND ${ACTIVE_TASK_RUN} RETURNING *`,
    now,
    now,
    taskId,
  );
  for (const run of runs) await projectTaskRun(db, run.id);
  return runs;
};

export const reopenWaitingRun = async (
  db: SqliteExecutor,
  runId: string,
  now: number,
): Promise<boolean> => {
  const changed = await db.runCounted(
    `UPDATE task_runs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'waiting'`,
    now,
    runId,
  );
  if (changed) await projectTaskRun(db, runId);
  return changed > 0;
};

/** Reopens a completed/waiting/failed one-off run in its existing Conversation. */
export const reopenTaskRun = async (
  db: SqliteExecutor,
  runId: string,
  now: number,
): Promise<boolean> => {
  const changed = await db.runCounted(
    `UPDATE task_runs
        SET status = 'running', completed_at = NULL, callback_delivered = 0,
            published_artifact_refs_json = '[]',
            conclusion_json = NULL, updated_at = ?
      WHERE id = ? AND status IN ('done','waiting','failed')`,
    now,
    runId,
  );
  if (changed) await projectTaskRun(db, runId);
  return changed > 0;
};

export const recordRunConclusion = async (
  db: SqliteExecutor,
  runId: string,
  conclusion: RunConclusion,
  now: number,
): Promise<void> => {
  const changed = await db.runCounted(
    `UPDATE task_runs SET conclusion_json = ?, updated_at = ? WHERE id = ? AND status <> 'cancelled'`,
    JSON.stringify(conclusion),
    now,
    runId,
  );
  if (changed) await projectTaskRun(db, runId);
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

/* ---------------------------------------------------------------- */
/* Usage logs & Run traces (re-exported from ./usage for callers)   */
/* ---------------------------------------------------------------- */

export { accrueUsage, recordRunTrace, tokensInRange } from "./usage";

export const listRunTraces = async (db: SqliteExecutor, limit = 20): Promise<RunTrace[]> => {
  const rows = await db.all<TraceRow>(
    `SELECT * FROM run_traces ORDER BY created_at DESC LIMIT ?`,
    limit,
  );
  return rows.map((row) => ({
    id: row.id,
    session_id: row.session_id,
    task_id: row.task_id,
    run_id: row.run_id,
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
