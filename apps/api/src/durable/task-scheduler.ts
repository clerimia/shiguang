import { Cron } from "croner";
import { ModelError } from "../agent/pi-providers";
import { earliestAlarmAt, requeueClaimedTaskRun } from "../domains/task";
import { ApiError } from "../lib/errors";
import { modelFailureMessages, type ModelFailureReason } from "../services/model-availability";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";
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

export interface SchedulerGuard {
  /** Capture the current operating fence token (e.g. recovery epoch). Returns null if frozen. */
  capture(): Promise<unknown> | unknown;
  /** True when the captured token is still active (not frozen, same recovery generation). */
  isActive(token: unknown, executor?: SqliteExecutor): Promise<boolean> | boolean;
  /** Execute a SQLite transaction serialized with freeze/unfreeze iff token is still active. */
  runIfActive<T>(
    token: unknown,
    fn: (tx: SqliteExecutor) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }>;
}

export interface TaskSchedulerDeps {
  db: SqliteDatabase;
  now: () => number;
  guard?: SchedulerGuard;
  getModelAvailability?: () => SchedulerModelAvailability | Promise<SchedulerModelAvailability>;
  /** Legacy ModelGuard only knows temporary blocking. Ignored when a snapshot is supplied. */
  isModelBlocked?: () => Promise<boolean>;
  disableSystemRhythms?: boolean;
  executeTaskRun: (run: TaskRunRow, task: TaskRow, guardToken?: unknown) => Promise<void>;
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

  /** 将外部唤醒时间（如模型探测）与触发器和临时退避时间合并，保持逻辑时钟。 */
  async nextAlarmAt(
    otherAt: number | null | undefined,
    drain: Pick<DrainResult, "retryAt">,
  ): Promise<number | null> {
    return earliestAlarmAt(otherAt, drain.retryAt, await nextTriggerFireAt(this.deps.db));
  }

  private async gate(phase: "timer" | "claim"): Promise<ModelGate> {
    const { getModelAvailability, isModelBlocked, now } = this.deps;
    if (getModelAvailability) return modelGate(await getModelAvailability(), now());
    if (!isModelBlocked) return { action: "skip", reason: "not_configured" };
    if (phase === "timer" || !(await isModelBlocked())) return { action: "allow" };
    return modelGate({ availability: "blocked", reason: "unavailable" }, now());
  }

  private async captureGuard(): Promise<{ active: boolean; token: unknown }> {
    const { guard } = this.deps;
    if (!guard) return { active: true, token: null };
    const token = await guard.capture();
    return { active: token !== null, token };
  }

  private async isGuardActive(token: unknown): Promise<boolean> {
    const { guard } = this.deps;
    return guard ? Boolean(await guard.isActive(token)) : true;
  }

  private async runGuarded<T>(
    token: unknown,
    fn: (tx: SqliteExecutor) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const { guard, db } = this.deps;
    if (guard) return guard.runIfActive(token, fn);
    return { ok: true, value: await db.transaction(fn) };
  }

  async tickTriggers(): Promise<TickResult> {
    const { db } = this.deps;
    const result: TickResult = { enqueued: 0, skippedMisfire: 0, skippedModel: 0, deduplicated: 0 };
    const captured = await this.captureGuard();
    if (!captured.active) return result;
    const { token } = captured;
    const now = this.deps.now();
    const due = await dueTriggers(db, now);
    if (!due.length) return result;
    if (!(await this.isGuardActive(token))) return result;
    const gate = await this.gate("timer");
    if (!(await this.isGuardActive(token))) return result;
    if (gate.action === "skip") {
      const skipped = await this.skipPending(gate.reason, now, token);
      if (skipped === null) return result;
      result.skippedModel = skipped;
    }

    for (const { id } of due) {
      if (!(await this.isGuardActive(token))) return result;
      const txRes = await this.runGuarded(token, async (tx) => {
        const trigger = await getTriggerRow(tx, id);
        if (!trigger?.enabled || trigger.next_fire_at === null || trigger.next_fire_at > now)
          return null;
        const task = await getTaskRow(tx, trigger.task_id);
        if (!task) {
          await advanceTriggerAfterFire(tx, id, null, now, true);
          return null;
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
            return null;
          }
          plannedAt = window.latestDue;
          nextFireAt = window.nextFuture;
        }
        if (this.deps.disableSystemRhythms && SYSTEM_RHYTHM_SET.has(task.id)) {
          await advanceTriggerAfterFire(tx, id, nextFireAt, now, once);
          return null;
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
        if (!inserted) return "deduplicated" as const;
        if (skipReason === "misfire") return "skippedMisfire" as const;
        if (skipReason) return "skippedModel" as const;
        return "enqueued" as const;
      });
      if (!txRes.ok) return result;
      if (txRes.value) result[txRes.value]++;
    }

    return result;
  }

  /** A repaired configuration must never revive work that was pending when it was lost. */
  private async skipPending(
    reason: RepairReason,
    now: number,
    token: unknown,
  ): Promise<number | null> {
    const res = await this.runGuarded(token, async (tx) => {
      const pending = await tx.all<{ id: string }>(
        "SELECT id FROM task_runs WHERE status = 'queued' AND session_kind IN ('task', 'dreaming')",
      );
      for (const { id } of pending) await markTaskRunSkipped(tx, id, reason, now);
      return pending.length;
    });
    return res.ok ? res.value : null;
  }

  private async stopIfBlocked(
    result: DrainResult,
    gate: ModelGate,
    token: unknown,
  ): Promise<boolean> {
    if (gate.action === "allow") return false;
    result.blocked = true;
    result.modelReason = gate.reason;
    if (gate.action === "defer") {
      result.retryAt = gate.retryAt;
    } else {
      const skipped = await this.skipPending(gate.reason, this.deps.now(), token);
      if (skipped === null) return true;
      result.skippedModel = skipped;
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
    const captured = await this.captureGuard();
    if (!captured.active) return result;
    const { token } = captured;
    if (!(await listQueuedTaskRuns(db, 1)).length) return result;
    if (!(await this.isGuardActive(token))) return result;
    const gate = await this.gate("claim");
    if (!(await this.isGuardActive(token))) return result;
    if (gate.action !== "skip") {
      const collapsed = await this.runGuarded(token, (tx) =>
        collapseQueuedTriggerRuns(tx, this.deps.now()),
      );
      if (!collapsed.ok) return result;
    }
    if (await this.stopIfBlocked(result, gate, token)) return result;

    const running = await countRunningTaskRuns(db);
    let slots = MAX_CONCURRENT_TASK_RUNS - running;

    // A page may consist entirely of invalid schedules. Refill from the head
    // after removing them so a manual run behind them needs no extra alarm.
    let queued: TaskRunRow[];
    do {
      if (!(await this.isGuardActive(token))) return result;
      queued = await listQueuedTaskRuns(db, QUEUE_PAGE_SIZE);
      for (const run of queued) {
        const countsAgainstCap = run.session_kind === "task";
        if (countsAgainstCap && slots <= 0) continue;
        if (!(await this.isGuardActive(token))) return result;
        if (await this.stopIfBlocked(result, await this.gate("claim"), token)) return result;
        if (!(await this.isGuardActive(token))) return result;

        const now = this.deps.now();
        const task = await getTaskRow(db, run.task_id);
        if (!task) {
          const skipped = await this.runGuarded(token, (tx) =>
            markTaskRunSkipped(tx, run.id, "task_deleted", now),
          );
          if (!skipped.ok) return result;
          continue;
        }

        if (run.trigger_id || run.dedupe_key?.startsWith("trigger:")) {
          const trigger = run.trigger_id ? await getTriggerRow(db, run.trigger_id) : null;
          if (!trigger || trigger.task_id !== run.task_id) {
            const skipped = await this.runGuarded(token, (tx) =>
              markTaskRunSkipped(tx, run.id, "trigger_deleted", now),
            );
            if (!skipped.ok) return result;
            continue;
          }
          const reason = planSkipReason(trigger, run.planned_at, now);
          if (reason) {
            const skipped = await this.runGuarded(token, (tx) =>
              markTaskRunSkipped(tx, run.id, reason, now),
            );
            if (!skipped.ok) return result;
            continue;
          }
          const hasActive = await hasActiveRunForTask(db, run.task_id, run.id);
          if (hasActive) {
            const policy = trigger.overlap_policy;
            if (policy === "skip") {
              const skipped = await this.runGuarded(token, (tx) =>
                markTaskRunSkipped(tx, run.id, "overlap", now),
              );
              if (!skipped.ok) return result;
              result.skippedOverlap++;
              continue;
            }
            if (policy === "cancel_previous") {
              if (!(await this.isGuardActive(token))) return result;
              await this.deps.cancelActiveRunsForTask(run.task_id);
            }
          }
        }

        const claimedRes = await this.runGuarded(token, (tx) =>
          claimQueuedTaskRun(tx, run.id, now),
        );
        if (!claimedRes.ok) return result;
        if (!claimedRes.value) continue;

        if (countsAgainstCap) slots--;
        result.started++;
        if (!(await this.isGuardActive(token))) return result;
        const claimedRun: TaskRunRow = { ...run, status: "running", updated_at: now };
        let releasedClaim = false;
        try {
          // 认领事务期间模型状态可能变化。下次唤醒仍需重新检查错过时间与重叠策略。
          const launchGate = await this.gate("claim");
          if (launchGate.action !== "allow") {
            const released = await this.runGuarded(token, (tx) =>
              requeueClaimedTaskRun(tx, run.id, this.deps.now()),
            );
            if (!released.ok || !released.value) return result;
            releasedClaim = true;
            result.started--;
            await this.stopIfBlocked(result, launchGate, token);
            return result;
          }
          if (!(await this.isGuardActive(token))) return result;
          const late =
            run.trigger_id && run.planned_at !== null && run.planned_at < now
              ? `Late: scheduled=${new Date(run.planned_at).toISOString()} actual=${new Date(now).toISOString()}`
              : null;
          await this.deps.executeTaskRun(
            claimedRun,
            late ? { ...task, prompt: `${task.prompt}\n\n${late}` } : task,
            token,
          );
        } catch (error) {
          if (releasedClaim) throw error;
          const isFreeze = error instanceof ApiError && error.code === "RECOVERY_MODE";
          if (isFreeze || !(await this.isGuardActive(token))) return result;
          const reason = error instanceof ModelError ? error.reason : "launch_failed";
          const failedAt = this.deps.now();
          const recorded = await this.runGuarded(token, async (tx) => {
            await recordRunConclusion(
              tx,
              run.id,
              {
                kind: "failed",
                summary: reason === "launch_failed" ? "启动失败" : modelFailureMessages[reason],
              },
              failedAt,
            );
            await updateTaskRunStatus(tx, run.id, "failed", failedAt);
          });
          if (!recorded.ok || !(await this.isGuardActive(token))) return result;
          this.deps.onLaunchFailed?.(run.id, reason);
          if (countsAgainstCap) slots++;
        }
      }
    } while (slots > 0 && queued.length === QUEUE_PAGE_SIZE);

    return result;
  }
}
