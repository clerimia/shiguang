import type {
  ArtifactRef,
  Channel,
  MachineRole,
  RunConclusion,
  RunOutcome,
  RunTrace,
  SessionKind,
  TaskRun,
  TaskRunStatus,
  TaskSource,
  TriggerType,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import type { SqliteExecutor } from "../../durable/sqlite";
import { encodeArtifactRefs, normalizeChannel, parseJson, readArtifactRefs } from "./task-helpers";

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

interface TaskRunSeedRow {
  source: TaskSource;
  source_artifact_refs_json: string;
  authorized_machine_id: string | null;
  authorized_machine_role: MachineRole | null;
  memory_import_path: string | null;
  memory_import_attachment_refs_json: string;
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

const ACTIVE_TASK_RUN = `session_kind = 'task' AND status IN ('queued','running','waiting')`;

const completionTime = (status: TaskRunStatus, now: number): number | null =>
  status === "done" || status === "failed" || status === "cancelled" || status === "skipped"
    ? now
    : null;

const getTaskRunSeed = async (db: SqliteExecutor, taskId: string): Promise<TaskRunSeedRow | null> =>
  (await db.get<TaskRunSeedRow>(
    `SELECT source, source_artifact_refs_json, authorized_machine_id, authorized_machine_role,
            memory_import_path, memory_import_attachment_refs_json
       FROM tasks WHERE id = ?`,
    taskId,
  )) ?? null;

// A run retains its exact authorization even if the owner edits the routine later.
const runBinding = async (db: SqliteExecutor, task: TaskRunSeedRow | null, id?: string | null) => {
  const explicit = id ?? task?.authorized_machine_id;
  if (explicit) {
    return {
      id: explicit,
      role: task?.authorized_machine_id === explicit ? task.authorized_machine_role : null,
    };
  }
  if (task?.source === "memory_import") return null;
  return db.get<{ id: string; role: string }>(
    "SELECT id,role FROM machine_nodes WHERE role='primary' AND enabled=1 LIMIT 1",
  );
};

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

/** 只撤回尚未建立会话的认领，调用方在恢复保护事务中执行。 */
export const requeueClaimedTaskRun = async (
  db: SqliteExecutor,
  runId: string,
  now: number,
): Promise<boolean> => {
  const changed = await db.runCounted(
    `UPDATE task_runs SET status = 'queued', updated_at = MAX(updated_at, ?)
      WHERE id = ? AND status = 'running' AND conversation_id IS NULL`,
    now,
    runId,
  );
  if (changed > 0) await projectTaskRun(db, runId);
  return changed > 0;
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
  const task = await getTaskRunSeed(db, input.taskId);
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
  const task = await getTaskRunSeed(db, input.taskId);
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
