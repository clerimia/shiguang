import { Cron } from "croner";
import { ModelError } from "../agent/pi-providers";
import { modelFailureMessages, type ModelFailureReason } from "../services/model-availability";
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
  SYSTEM_RHYTHM_TASK_IDS,
  updateTaskRunStatus,
  type TaskRow,
  type TaskRunRow,
} from "./repos/tasks";
import {
  advanceTriggerAfterFire,
  collapseQueuedTriggerRuns,
  DEFAULT_MISFIRE_GRACE_MS,
  dueTriggers,
  getTriggerRow,
  nextTriggerFireAt,
  syncTaskScheduleSummary,
  type TaskTriggerRow,
} from "./repos/triggers";

export const MAX_CONCURRENT_TASK_RUNS = 3;
export { DEFAULT_MISFIRE_GRACE_MS };
const QUEUE_PAGE_SIZE = 20;
const DEFAULT_RETRY_MS = 60_000;
const SYSTEM_RHYTHM_SET = new Set<string>(SYSTEM_RHYTHM_TASK_IDS);

type RepairReason =
  "not_configured" | "unverified" | "auth_failed" | "invalid_model" | "insufficient_balance";
type RetryReason = "unavailable" | "rate_limited" | "daily_limit";

/** UserHub supplies a local snapshot for the effective configuration, never a live probe.
 * retryAt is absolute epoch milliseconds, including the local reset for daily_limit. */
export type SchedulerModelAvailability =
  | { availability: "ready" }
  | { availability: "unconfigured"; reason?: "not_configured" }
  | { availability: "unverified"; reason?: RepairReason }
  | { availability: "blocked"; reason: RepairReason | RetryReason; retryAt?: number | null };

type ModelGate =
  | { action: "allow" }
  | { action: "skip"; reason: RepairReason }
  | { action: "defer"; reason: RetryReason; retryAt: number };

const modelGate = (state: SchedulerModelAvailability, now: number): ModelGate => {
  switch (state.availability) {
    case "ready":
      return { action: "allow" };
    case "unconfigured":
      return { action: "skip", reason: "not_configured" };
    case "unverified":
      return { action: "skip", reason: state.reason ?? "unverified" };
    case "blocked": {
      const { reason, retryAt } = state;
      if (reason === "unavailable" || reason === "rate_limited" || reason === "daily_limit") {
        return {
          action: "defer",
          reason,
          retryAt:
            retryAt != null && Number.isFinite(retryAt) && retryAt > now
              ? retryAt
              : now + DEFAULT_RETRY_MS,
        };
      }
      return { action: "skip", reason };
    }
  }
};

const expired = (trigger: TaskTriggerRow, plannedAt: number, now: number) =>
  now - plannedAt >
  (trigger.misfire_grace_ms > 0 ? trigger.misfire_grace_ms : DEFAULT_MISFIRE_GRACE_MS);

const planSkipReason = (trigger: TaskTriggerRow, plannedAt: number | null, now: number) => {
  // A once is automatically disabled in the same transaction that queues its run.
  const once = trigger.trigger_kind === "once";
  const consumed = once && trigger.last_fired_at !== null && trigger.next_fire_at === null;
  if (!trigger.enabled && !consumed) return "trigger_disabled";
  if (once && trigger.fire_at !== plannedAt) return "trigger_rescheduled";
  if (plannedAt === null || expired(trigger, plannedAt, now)) return "misfire";
  // A recovery signal or a free slot can wake the scheduler before the timer.
  const next = trigger.next_fire_at;
  if (!once && next !== null && next > plannedAt && next <= now) return "superseded";
  return null;
};

export interface TaskSchedulerDeps {
  db: SqliteDatabase;
  now: () => number;
  getModelAvailability?: () => SchedulerModelAvailability | Promise<SchedulerModelAvailability>;
  /** Legacy ModelGuard only knows temporary blocking. Ignored when a snapshot is supplied. */
  isModelBlocked?: () => Promise<boolean>;
  disableSystemRhythms?: boolean;
  executeTaskRun: (run: TaskRunRow, task: TaskRow) => Promise<void>;
  onLaunchFailed?: (runId: string, reason: ModelFailureReason | "launch_failed") => void;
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
  skippedModel: number;
  deduplicated: number;
}

export interface DrainResult {
  started: number;
  skippedOverlap: number;
  blocked: boolean;
  skippedModel: number;
  modelReason: RepairReason | RetryReason | null;
  retryAt: number | null;
}

/**
 * Logical 3-layer decoupled scheduler inside UserHub DO (RFC-0004):
 * - Timer (`tickTriggers`): idempotent due-trigger enqueue + misfire collapse, zero LLM wait.
 * - Inbox: `task_runs(status = 'queued')` persisted in SQLite.
 * - Scheduler (`drainQueue`): concurrency cap, overlap policy, ModelGuard gate.
 */
export class TaskScheduler {
  constructor(private readonly deps: TaskSchedulerDeps) {}

  /** UserHub calls tickTriggers, then drainQueue, then merges its earliest non-model
   * deadline (e.g. approval expiry) here. Only a temporary block adds a retry. */
  async nextAlarmAt(
    nonModelAt: number | null,
    drain: Pick<DrainResult, "retryAt">,
  ): Promise<number | null> {
    const times = [nonModelAt, await nextTriggerFireAt(this.deps.db), drain.retryAt].filter(
      (at): at is number => at !== null,
    );
    return times.length ? Math.min(...times) : null;
  }

  private async gate(phase: "timer" | "claim"): Promise<ModelGate> {
    const { getModelAvailability, isModelBlocked, now } = this.deps;
    if (getModelAvailability) return modelGate(await getModelAvailability(), now());
    if (!isModelBlocked) return { action: "skip", reason: "not_configured" };
    if (phase === "timer" || !(await isModelBlocked())) return { action: "allow" };
    return modelGate({ availability: "blocked", reason: "unavailable" }, now());
  }

  async tickTriggers(): Promise<TickResult> {
    const { db } = this.deps;
    const now = this.deps.now();
    const due = await dueTriggers(db, now);
    const result: TickResult = { enqueued: 0, skippedMisfire: 0, skippedModel: 0, deduplicated: 0 };
    if (!due.length) return result;
    const gate = await this.gate("timer");
    if (gate.action === "skip") result.skippedModel = await this.skipPending(gate.reason, now);

    for (const { id } of due) {
      await db.transaction(async (tx) => {
        const trigger = await getTriggerRow(tx, id);
        if (!trigger?.enabled || trigger.next_fire_at === null || trigger.next_fire_at > now)
          return;
        const task = await getTaskRow(tx, trigger.task_id);
        if (!task) {
          await advanceTriggerAfterFire(tx, id, null, now, true);
          return;
        }
        const once = trigger.trigger_kind === "once";
        let plannedAt = trigger.fire_at ?? trigger.next_fire_at;
        let nextFireAt: number | null = null;
        if (!once) {
          let window;
          try {
            window = collapseCronWindow(trigger, now);
          } catch {
            window = null;
          }
          if (!window) {
            await advanceTriggerAfterFire(tx, id, null, now, true);
            await syncTaskScheduleSummary(tx, task.id, now);
            return;
          }
          plannedAt = window.latestDue;
          nextFireAt = window.nextFuture;
        }
        if (this.deps.disableSystemRhythms && SYSTEM_RHYTHM_SET.has(task.id)) {
          await advanceTriggerAfterFire(tx, id, nextFireAt, now, once);
          return;
        }
        const skipReason =
          gate.action === "skip"
            ? gate.reason
            : expired(trigger, plannedAt, now)
              ? "misfire"
              : null;
        const { inserted } = await enqueueTaskRunIdempotent(
          tx,
          {
            taskId: task.id,
            triggerId: id,
            dedupeKey: `trigger:${id}:${plannedAt}`,
            sessionKind: task.id === "sys_dreaming" ? "dreaming" : "task",
            status: skipReason ? "skipped" : "queued",
            triggerType:
              once && task.source === "follow_up_timer"
                ? "follow_up_timer"
                : task.id === "sys_dreaming"
                  ? "dreaming"
                  : "routine_schedule",
            triggerSource: id,
            sourceChannel: trigger.target_channel,
            targetChannel: trigger.target_channel,
            plannedAt,
            skipReason,
          },
          now,
        );
        if (!once && !skipReason) await collapseQueuedTriggerRuns(tx, now, id);
        await advanceTriggerAfterFire(tx, id, nextFireAt, now, once);
        await syncTaskScheduleSummary(tx, task.id, now);
        if (!inserted) {
          result.deduplicated++;
        } else if (skipReason === "misfire") {
          result.skippedMisfire++;
        } else if (skipReason) {
          result.skippedModel++;
        } else {
          result.enqueued++;
        }
      });
    }

    return result;
  }

  /** A repaired configuration must never revive work that was pending when it was lost. */
  private async skipPending(reason: RepairReason, now: number): Promise<number> {
    return this.deps.db.transaction(async (tx) => {
      const pending = await tx.all<{ id: string }>(
        "SELECT id FROM task_runs WHERE status = 'queued' AND session_kind IN ('task', 'dreaming')",
      );
      for (const { id } of pending) await markTaskRunSkipped(tx, id, reason, now);
      return pending.length;
    });
  }

  private async stopIfBlocked(result: DrainResult, gate: ModelGate): Promise<boolean> {
    if (gate.action === "allow") return false;
    result.blocked = true;
    result.modelReason = gate.reason;
    if (gate.action === "defer") {
      result.retryAt = gate.retryAt;
    } else {
      result.skippedModel = await this.skipPending(gate.reason, this.deps.now());
    }
    return true;
  }

  async drainQueue(): Promise<DrainResult> {
    const { db } = this.deps;
    const result: DrainResult = {
      started: 0,
      skippedOverlap: 0,
      blocked: false,
      skippedModel: 0,
      modelReason: null,
      retryAt: null,
    };
    if (!(await listQueuedTaskRuns(db, 1)).length) return result;
    const gate = await this.gate("claim");
    if (gate.action !== "skip") {
      await db.transaction((tx) => collapseQueuedTriggerRuns(tx, this.deps.now()));
    }
    if (await this.stopIfBlocked(result, gate)) return result;

    const running = await countRunningTaskRuns(db);
    let slots = MAX_CONCURRENT_TASK_RUNS - running;

    // A page may consist entirely of invalid schedules. Refill from the head
    // after removing them so a manual run behind them needs no extra alarm.
    let queued: TaskRunRow[];
    do {
      queued = await listQueuedTaskRuns(db, QUEUE_PAGE_SIZE);
      for (const run of queued) {
        const countsAgainstCap = run.session_kind === "task";
        if (countsAgainstCap && slots <= 0) continue;
        if (await this.stopIfBlocked(result, await this.gate("claim"))) return result;

        const now = this.deps.now();
        const task = await getTaskRow(db, run.task_id);
        if (!task) {
          await markTaskRunSkipped(db, run.id, "task_deleted", now);
          continue;
        }

        if (run.trigger_id || run.dedupe_key?.startsWith("trigger:")) {
          const trigger = run.trigger_id ? await getTriggerRow(db, run.trigger_id) : null;
          if (!trigger || trigger.task_id !== run.task_id) {
            await markTaskRunSkipped(db, run.id, "trigger_deleted", now);
            continue;
          }
          const reason = planSkipReason(trigger, run.planned_at, now);
          if (reason) {
            await markTaskRunSkipped(db, run.id, reason, now);
            continue;
          }
          const hasActive = await hasActiveRunForTask(db, run.task_id, run.id);
          if (hasActive) {
            const policy = trigger.overlap_policy;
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
          const late =
            run.trigger_id && run.planned_at !== null && run.planned_at < now
              ? `Late: scheduled=${new Date(run.planned_at).toISOString()} actual=${new Date(now).toISOString()}`
              : null;
          await this.deps.executeTaskRun(
            claimedRun,
            late ? { ...task, prompt: `${task.prompt}\n\n${late}` } : task,
          );
        } catch (error) {
          const reason = error instanceof ModelError ? error.reason : "launch_failed";
          const now = this.deps.now();
          await recordRunConclusion(
            db,
            run.id,
            {
              kind: "failed",
              summary: reason === "launch_failed" ? "启动失败" : modelFailureMessages[reason],
            },
            now,
          );
          await updateTaskRunStatus(db, run.id, "failed", now);
          this.deps.onLaunchFailed?.(run.id, reason);
          if (countsAgainstCap) slots++;
        }
      }
    } while (slots > 0 && queued.length === QUEUE_PAGE_SIZE);

    return result;
  }
}
