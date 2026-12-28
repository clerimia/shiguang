import { Cron } from "croner";
import type { ModelUnavailableReason } from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";
import {
  claimQueuedTaskRun,
  countRunningTaskRuns,
  enqueueTaskRunIdempotent,
  getTaskRow,
  getTaskRunRow,
  hasActiveRunForTask,
  listQueuedTaskRuns,
  markTaskRunSkipped,
  parseArtifactRefs,
  parseStringList,
  recordRunConclusion,
  requeueClaimedTaskRun,
  skipAllQueuedModelRuns,
  updateTaskRunStatus,
  type TaskRow,
  type TaskRunExecutionContext,
  type TaskRunRow,
} from "./repos/tasks";
import {
  advanceTriggerAfterFire,
  dueTriggers,
  getTriggerRow,
  syncTaskScheduleSummary,
  type TaskTriggerRow,
} from "./repos/triggers";

export const MAX_CONCURRENT_TASK_RUNS = 3;
export const DEFAULT_MISFIRE_GRACE_MS = 30 * 60_000;

export type ModelGate =
  | { status: "ready" }
  | { status: "manual_fix"; reason: ModelUnavailableReason }
  | { status: "transient_block"; reason: ModelUnavailableReason; retryAfterMs?: number };

export interface TaskSchedulerDeps {
  db: SqliteDatabase;
  now: () => number;
  getModelGate?: () => Promise<ModelGate>;
  isModelBlocked?: () => Promise<boolean>;
  executeTaskRun: (
    run: TaskRunRow,
    task: TaskRow,
  ) => Promise<void | Extract<ModelGate, { status: "transient_block" }>>;
  cancelActiveRunsForTask: (taskId: string) => Promise<void>;
}

/**
 * Resolves the latest scheduled occurrence `<= now` and the next occurrence `> now`
 * without looping through arbitrarily long downtime windows.
 */
export const collapseCronWindow = (
  trigger: Pick<TaskTriggerRow, "cron_expr" | "timezone" | "next_fire_at">,
  now: number,
): { latestDue: number; nextFuture: number | null } | null => {
  if (!trigger.cron_expr?.trim() || trigger.next_fire_at === null) return null;
  const timezone = trigger.timezone || "Asia/Shanghai";
  const cron = new Cron(trigger.cron_expr.trim(), { timezone, paused: true });
  const nextFuture = cron.nextRun(new Date(now))?.getTime() ?? null;

  let latestDue = trigger.next_fire_at;
  const atNow = cron.nextRun(new Date(now - 1))?.getTime() ?? null;
  if (atNow !== null && atNow <= now && atNow >= trigger.next_fire_at) {
    latestDue = atNow;
  } else {
    const prev = cron.previousRuns(1, new Date(now))[0]?.getTime() ?? null;
    if (prev !== null && prev <= now && prev >= trigger.next_fire_at) {
      latestDue = prev;
    }
  }
  return { latestDue, nextFuture };
};

export interface TickResult {
  enqueued: number;
  skippedMisfire: number;
  skippedModelUnavailable: number;
  foldedSuperseded: number;
  deduplicated: number;
}

export interface DrainResult {
  started: number;
  skippedOverlap: number;
  skippedExpired: number;
  skippedDisabled: number;
  skippedManualFix: number;
  foldedSuperseded: number;
  blocked: boolean;
  blockReason?: ModelUnavailableReason;
}

const foldQueuedRunsForTrigger = async (
  db: SqliteExecutor,
  triggerId: string,
  now: number,
): Promise<number> => {
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM task_runs
      WHERE trigger_id = ? AND status = 'queued' AND session_kind IN ('task','dreaming')
      ORDER BY COALESCE(planned_at, started_at) DESC, started_at DESC, rowid DESC`,
    triggerId,
  );
  let folded = 0;
  for (const stale of rows.slice(1)) {
    await markTaskRunSkipped(db, stale.id, "superseded", now);
    folded++;
  }
  return folded;
};

const foldAllQueuedTriggerRuns = async (db: SqliteDatabase, now: number): Promise<number> => {
  const triggerIds = await db.all<{ trigger_id: string }>(
    `SELECT trigger_id FROM task_runs
      WHERE trigger_id IS NOT NULL AND status = 'queued' AND session_kind IN ('task','dreaming')
      GROUP BY trigger_id
      HAVING COUNT(*) > 1`,
  );
  if (triggerIds.length === 0) return 0;
  let total = 0;
  await db.transaction(async (tx) => {
    for (const row of triggerIds) {
      total += await foldQueuedRunsForTrigger(tx, row.trigger_id, now);
    }
  });
  return total;
};

const freezeScheduledExecutionContext = async (
  tx: SqliteExecutor,
  task: TaskRow,
): Promise<TaskRunExecutionContext> => {
  const sourceRefs = parseArtifactRefs(task.source_artifact_refs_json);
  const authorizedMachineIds = parseStringList(task.authorized_machine_ids_json);
  const observedHeads: Record<string, number> = {};
  for (const ref of sourceRefs) {
    if (ref.artifact_id in observedHeads) continue;
    const row = await tx.get<{ current_version: number }>(
      `SELECT current_version FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
      ref.artifact_id,
    );
    if (row) {
      observedHeads[ref.artifact_id] = Number(row.current_version);
    }
  }
  return {
    source_artifact_refs: sourceRefs,
    authorized_machine_ids: authorizedMachineIds,
    ...(Object.keys(observedHeads).length > 0 ? { observed_heads: observedHeads } : {}),
  };
};

/**
 * Logical 3-layer decoupled scheduler inside UserHub DO (RFC-0004):
 * - Timer (`tickTriggers`): idempotent due-trigger enqueue + misfire collapse, zero LLM wait.
 * - Inbox: `task_runs(status = 'queued')` persisted in SQLite.
 * - Scheduler (`drainQueue`): concurrency cap, overlap policy, ModelGuard gate.
 */
export class TaskScheduler {
  constructor(private readonly deps: TaskSchedulerDeps) {}

  private async resolveGate(): Promise<ModelGate> {
    if (this.deps.getModelGate) {
      return this.deps.getModelGate();
    }
    if (this.deps.isModelBlocked && (await this.deps.isModelBlocked())) {
      return { status: "transient_block", reason: "unavailable" };
    }
    return { status: "ready" };
  }

  async skipQueuedModelRuns(reason: string): Promise<number> {
    return skipAllQueuedModelRuns(this.deps.db, reason, this.deps.now());
  }

  async tickTriggers(): Promise<TickResult> {
    const { db } = this.deps;
    const now = this.deps.now();
    const gate = await this.resolveGate();
    const due = await dueTriggers(db, now);
    const result: TickResult = {
      enqueued: 0,
      skippedMisfire: 0,
      skippedModelUnavailable: 0,
      foldedSuperseded: 0,
      deduplicated: 0,
    };

    for (const trigger of due) {
      const graceMs =
        trigger.misfire_grace_ms > 0 ? trigger.misfire_grace_ms : DEFAULT_MISFIRE_GRACE_MS;

      if (trigger.trigger_kind === "once") {
        const plannedAt = trigger.fire_at ?? trigger.next_fire_at ?? now;
        const dedupeKey = `trigger:${trigger.id}:${plannedAt}`;
        const isManualFix = gate.status === "manual_fix";
        const isMisfireExpired = !isManualFix && now - plannedAt > graceMs;
        const status: "queued" | "skipped" = isManualFix || isMisfireExpired ? "skipped" : "queued";
        const skipReason = isManualFix ? gate.reason : isMisfireExpired ? "misfire" : null;

        await db.transaction(async (tx) => {
          const task = await getTaskRow(tx, trigger.task_id);
          if (!task) {
            await advanceTriggerAfterFire(tx, trigger.id, null, now, true);
            return;
          }
          const executionContext =
            status === "queued" ? await freezeScheduledExecutionContext(tx, task) : undefined;
          const { inserted } = await enqueueTaskRunIdempotent(
            tx,
            {
              taskId: task.id,
              triggerId: trigger.id,
              dedupeKey,
              sessionKind: task.id === "sys_dreaming" ? "dreaming" : "task",
              ...(executionContext ? { executionContext } : {}),
              status,
              triggerType:
                task.source === "follow_up_timer" ? "follow_up_timer" : "routine_schedule",
              triggerSource: trigger.id,
              sourceChannel: trigger.target_channel,
              targetChannel: trigger.target_channel,
              plannedAt,
              skipReason,
            },
            now,
          );
          if (inserted && status === "queued" && gate.status === "transient_block") {
            result.foldedSuperseded += await foldQueuedRunsForTrigger(tx, trigger.id, now);
          }
          await advanceTriggerAfterFire(tx, trigger.id, null, now, true);
          await syncTaskScheduleSummary(tx, task.id, now);
          if (!inserted) {
            result.deduplicated++;
          } else if (isManualFix) {
            result.skippedModelUnavailable++;
          } else if (isMisfireExpired) {
            result.skippedMisfire++;
          } else {
            result.enqueued++;
          }
        });
        continue;
      }

      // Cron trigger with misfire collapse.
      let window: { latestDue: number; nextFuture: number | null } | null = null;
      try {
        window = collapseCronWindow(trigger, now);
      } catch {
        await advanceTriggerAfterFire(db, trigger.id, null, now, true);
        await syncTaskScheduleSummary(db, trigger.task_id, now);
        continue;
      }
      if (!window) {
        await advanceTriggerAfterFire(db, trigger.id, null, now, true);
        await syncTaskScheduleSummary(db, trigger.task_id, now);
        continue;
      }

      const isManualFix = gate.status === "manual_fix";
      const isMisfireExpired = !isManualFix && now - window.latestDue > graceMs;
      const status: "queued" | "skipped" = isManualFix || isMisfireExpired ? "skipped" : "queued";
      const skipReason = isManualFix ? gate.reason : isMisfireExpired ? "misfire" : null;
      const dedupeKey = `trigger:${trigger.id}:${window.latestDue}`;

      await db.transaction(async (tx) => {
        const task = await getTaskRow(tx, trigger.task_id);
        if (!task) {
          await advanceTriggerAfterFire(tx, trigger.id, null, now, true);
          return;
        }
        const executionContext =
          status === "queued" ? await freezeScheduledExecutionContext(tx, task) : undefined;
        const { inserted } = await enqueueTaskRunIdempotent(
          tx,
          {
            taskId: task.id,
            triggerId: trigger.id,
            dedupeKey,
            sessionKind: task.id === "sys_dreaming" ? "dreaming" : "task",
            ...(executionContext ? { executionContext } : {}),
            status,
            triggerType: task.id === "sys_dreaming" ? "dreaming" : "routine_schedule",
            triggerSource: trigger.id,
            sourceChannel: trigger.target_channel,
            targetChannel: trigger.target_channel,
            plannedAt: window.latestDue,
            skipReason,
          },
          now,
        );
        if (inserted && status === "queued" && gate.status === "transient_block") {
          result.foldedSuperseded += await foldQueuedRunsForTrigger(tx, trigger.id, now);
        }
        await advanceTriggerAfterFire(tx, trigger.id, window.nextFuture, now, false);
        await syncTaskScheduleSummary(tx, task.id, now);
        if (!inserted) {
          result.deduplicated++;
        } else if (isManualFix) {
          result.skippedModelUnavailable++;
        } else if (isMisfireExpired) {
          result.skippedMisfire++;
        } else {
          result.enqueued++;
        }
      });
    }

    return result;
  }

  async drainQueue(): Promise<DrainResult> {
    const { db } = this.deps;
    const nowAtStart = this.deps.now();
    const result: DrainResult = {
      started: 0,
      skippedOverlap: 0,
      skippedExpired: 0,
      skippedDisabled: 0,
      skippedManualFix: 0,
      foldedSuperseded: 0,
      blocked: false,
    };

    const initialGate = await this.resolveGate();
    if (initialGate.status === "manual_fix") {
      result.skippedManualFix = await this.skipQueuedModelRuns(initialGate.reason);
      result.blocked = true;
      result.blockReason = initialGate.reason;
      return result;
    }
    if (initialGate.status === "transient_block") {
      result.foldedSuperseded = await foldAllQueuedTriggerRuns(db, nowAtStart);
      result.blocked = true;
      result.blockReason = initialGate.reason;
      return result;
    }

    result.foldedSuperseded += await foldAllQueuedTriggerRuns(db, nowAtStart);

    const running = await countRunningTaskRuns(db);
    let slots = MAX_CONCURRENT_TASK_RUNS - running;

    const queued = await listQueuedTaskRuns(db, Math.max(Math.max(slots, 1) * 4, 20));
    for (const run of queued) {
      const countsAgainstCap = run.session_kind === "task";
      if (countsAgainstCap && slots <= 0) continue;

      const gate = await this.resolveGate();
      if (gate.status === "manual_fix") {
        result.skippedManualFix += await this.skipQueuedModelRuns(gate.reason);
        result.blocked = true;
        result.blockReason = gate.reason;
        break;
      }
      if (gate.status === "transient_block") {
        result.foldedSuperseded += await foldAllQueuedTriggerRuns(db, this.deps.now());
        result.blocked = true;
        result.blockReason = gate.reason;
        break;
      }

      const now = this.deps.now();
      const task = await getTaskRow(db, run.task_id);
      if (!task) {
        await markTaskRunSkipped(db, run.id, "task_deleted", now);
        continue;
      }

      if (run.trigger_id) {
        const trigger = await getTriggerRow(db, run.trigger_id);
        const disabled =
          !trigger ||
          task.schedule_status === "paused" ||
          (trigger.trigger_kind === "cron" && trigger.enabled !== 1) ||
          (trigger.trigger_kind === "once" &&
            trigger.enabled !== 1 &&
            trigger.last_fired_at === null);
        if (disabled) {
          await markTaskRunSkipped(db, run.id, "trigger_disabled", now);
          result.skippedDisabled++;
          continue;
        }

        const graceMs =
          trigger.misfire_grace_ms > 0 ? trigger.misfire_grace_ms : DEFAULT_MISFIRE_GRACE_MS;
        const plannedAt = run.planned_at ?? run.started_at;
        if (now - plannedAt > graceMs) {
          await markTaskRunSkipped(db, run.id, "misfire", now);
          result.skippedExpired++;
          continue;
        }

        const hasActive = await hasActiveRunForTask(db, run.task_id, run.id);
        if (hasActive) {
          const policy = trigger.overlap_policy ?? "skip";
          if (policy === "skip") {
            await markTaskRunSkipped(db, run.id, "overlap", now);
            result.skippedOverlap++;
            continue;
          }
          if (policy === "cancel_previous") {
            await this.deps.cancelActiveRunsForTask(run.task_id);
          }
        }
      }

      const claimed = await db.transaction(async (tx) => {
        if (!(await claimQueuedTaskRun(tx, run.id, now))) return null;
        // A reply could have updated both rows after the scheduler first read the queue.
        const claimedRun = await getTaskRunRow(tx, run.id);
        const claimedTask = await getTaskRow(tx, run.task_id);
        return claimedRun && claimedTask ? { run: claimedRun, task: claimedTask } : null;
      });
      if (!claimed) continue;

      if (countsAgainstCap) slots--;
      result.started++;
      let deferred;
      try {
        deferred = await this.deps.executeTaskRun(claimed.run, claimed.task);
      } catch (error) {
        const message = error instanceof Error ? error.message : "启动失败";
        await recordRunConclusion(
          db,
          run.id,
          { kind: "failed", summary: message },
          this.deps.now(),
        );
        await updateTaskRunStatus(db, run.id, "failed", this.deps.now());
        if (countsAgainstCap) slots++;
        continue;
      }
      if (deferred) {
        await requeueClaimedTaskRun(db, run.id, this.deps.now());
        result.started--;
        result.blocked = true;
        result.blockReason = deferred.reason;
        // A later wake goes through the normal misfire and overlap checks again.
        break;
      }
    }

    return result;
  }
}
