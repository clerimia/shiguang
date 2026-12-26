import { Cron } from "croner";
import type { SqliteDatabase } from "./sqlite";
import {
  claimQueuedTaskRun,
  countRunningTaskRuns,
  enqueueTaskRunIdempotent,
  getTaskRow,
  hasActiveRunForTask,
  listQueuedTaskRuns,
  markTaskRunSkipped,
  recordRunConclusion,
  updateTaskRunStatus,
  type TaskRow,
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

export interface TaskSchedulerDeps {
  db: SqliteDatabase;
  now: () => number;
  isModelBlocked: () => Promise<boolean>;
  executeTaskRun: (run: TaskRunRow, task: TaskRow) => Promise<void>;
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
  deduplicated: number;
}

export interface DrainResult {
  started: number;
  skippedOverlap: number;
  blocked: boolean;
}

/**
 * Logical 3-layer decoupled scheduler inside UserHub DO (RFC-0004):
 * - Timer (`tickTriggers`): idempotent due-trigger enqueue + misfire collapse, zero LLM wait.
 * - Inbox: `task_runs(status = 'queued')` persisted in SQLite.
 * - Scheduler (`drainQueue`): concurrency cap, overlap policy, ModelGuard gate.
 */
export class TaskScheduler {
  constructor(private readonly deps: TaskSchedulerDeps) {}

  async tickTriggers(): Promise<TickResult> {
    const { db } = this.deps;
    const now = this.deps.now();
    const due = await dueTriggers(db, now);
    const result: TickResult = { enqueued: 0, skippedMisfire: 0, deduplicated: 0 };

    for (const trigger of due) {
      const task = await getTaskRow(db, trigger.task_id);
      if (!task) {
        await advanceTriggerAfterFire(db, trigger.id, null, now, true);
        continue;
      }

      if (trigger.trigger_kind === "once") {
        const plannedAt = trigger.fire_at ?? trigger.next_fire_at ?? now;
        const dedupeKey = `trigger:${trigger.id}:${plannedAt}`;
        await db.transaction(async (tx) => {
          const { inserted } = await enqueueTaskRunIdempotent(
            tx,
            {
              taskId: task.id,
              triggerId: trigger.id,
              dedupeKey,
              sessionKind: task.id === "sys_dreaming" ? "dreaming" : "task",
              status: "queued",
              triggerType:
                task.source === "follow_up_timer" ? "follow_up_timer" : "routine_schedule",
              triggerSource: trigger.id,
              sourceChannel: trigger.target_channel,
              targetChannel: trigger.target_channel,
              plannedAt,
            },
            now,
          );
          await advanceTriggerAfterFire(tx, trigger.id, null, now, true);
          await syncTaskScheduleSummary(tx, task.id, now);
          if (inserted) result.enqueued++;
          else result.deduplicated++;
        });
        continue;
      }

      // Cron trigger with misfire collapse.
      let window: { latestDue: number; nextFuture: number | null } | null = null;
      try {
        window = collapseCronWindow(trigger, now);
      } catch {
        await advanceTriggerAfterFire(db, trigger.id, null, now, true);
        await syncTaskScheduleSummary(db, task.id, now);
        continue;
      }
      if (!window) {
        await advanceTriggerAfterFire(db, trigger.id, null, now, true);
        await syncTaskScheduleSummary(db, task.id, now);
        continue;
      }

      const graceMs =
        trigger.misfire_grace_ms > 0 ? trigger.misfire_grace_ms : DEFAULT_MISFIRE_GRACE_MS;
      const isMisfireExpired = now - window.latestDue > graceMs;
      const dedupeKey = `trigger:${trigger.id}:${window.latestDue}`;

      await db.transaction(async (tx) => {
        const { inserted } = await enqueueTaskRunIdempotent(
          tx,
          {
            taskId: task.id,
            triggerId: trigger.id,
            dedupeKey,
            sessionKind: task.id === "sys_dreaming" ? "dreaming" : "task",
            status: isMisfireExpired ? "skipped" : "queued",
            triggerType: task.id === "sys_dreaming" ? "dreaming" : "routine_schedule",
            triggerSource: trigger.id,
            sourceChannel: trigger.target_channel,
            targetChannel: trigger.target_channel,
            plannedAt: window.latestDue,
            skipReason: isMisfireExpired ? "misfire" : null,
          },
          now,
        );
        await advanceTriggerAfterFire(tx, trigger.id, window.nextFuture, now, false);
        await syncTaskScheduleSummary(tx, task.id, now);
        if (!inserted) {
          result.deduplicated++;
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
    const result: DrainResult = { started: 0, skippedOverlap: 0, blocked: false };

    if (await this.deps.isModelBlocked()) {
      result.blocked = true;
      return result;
    }

    const running = await countRunningTaskRuns(db);
    let slots = MAX_CONCURRENT_TASK_RUNS - running;

    const queued = await listQueuedTaskRuns(db, Math.max(Math.max(slots, 1) * 4, 20));
    for (const run of queued) {
      const countsAgainstCap = run.session_kind === "task";
      if (countsAgainstCap && slots <= 0) continue;
      if (await this.deps.isModelBlocked()) {
        result.blocked = true;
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
        const hasActive = await hasActiveRunForTask(db, run.task_id, run.id);
        if (hasActive) {
          const policy = trigger?.overlap_policy ?? "skip";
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

      const claimed = await claimQueuedTaskRun(db, run.id, now);
      if (!claimed) continue;

      if (countsAgainstCap) slots--;
      result.started++;
      const claimedRun: TaskRunRow = { ...run, status: "running", updated_at: now };
      try {
        await this.deps.executeTaskRun(claimedRun, task);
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
      }
    }

    return result;
  }
}
