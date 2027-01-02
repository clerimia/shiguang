import { describe, expect, it, vi } from "vitest";
import type { TaskTriggerRow } from "../../durable/repos/triggers";
import type { SqliteDatabase, SqliteExecutor } from "../../durable/sqlite";
import {
  collapseCronWindow,
  TaskScheduler,
  type SchedulerModelAvailability,
  type TaskSchedulerDeps,
} from "../../durable/task-scheduler";

const minute = 60_000;
const now = Date.UTC(2027, 0, 1, 9);
const trigger: TaskTriggerRow = {
  id: "hourly",
  task_id: "work",
  trigger_kind: "cron",
  cron_expr: "0 * * * *",
  timezone: "UTC",
  fire_at: null,
  target_channel: "web",
  enabled: 1,
  overlap_policy: "skip",
  misfire_grace_ms: minute,
  next_fire_at: now + 60 * minute,
  last_fired_at: now,
  created_at: now,
  updated_at: now,
};

const queued = (id: string, plannedAt: number | null = null) => ({
  id,
  task_id: plannedAt === null ? id : trigger.task_id,
  status: "queued",
  session_kind: "task",
  trigger_id: plannedAt === null ? null : trigger.id,
  planned_at: plannedAt,
});

// 用存储返回值控制领取时的快照；条件更新、跳过与投影仍执行真实仓储代码。
const fixture = (
  queue: ReturnType<typeof queued>[],
  options: {
    active?: "running" | "waiting";
    policy?: TaskTriggerRow["overlap_policy"];
    model?: SchedulerModelAvailability;
    tickAt?: number;
  } = {},
) => {
  const schedule = {
    ...trigger,
    overlap_policy: options.policy ?? "skip",
    next_fire_at: options.tickAt ? now - 24 * 60 * minute : trigger.next_fire_at,
  };
  const run = vi.fn();
  const runCounted = vi.fn().mockResolvedValue(1);
  const db = {
    transaction: async <T>(work: (tx: SqliteExecutor) => Promise<T>) => work(db),
    get: async (sql: string, id: string) => {
      if (sql.includes("FROM tasks")) return { id, prompt: "整理" };
      if (sql.includes("FROM task_triggers")) return schedule;
      if (sql.includes("FROM machine_nodes")) return undefined;
      if (sql.includes("SELECT * FROM task_runs WHERE id = ?")) return { id };
      if (sql.includes("COUNT(*)")) {
        const matches = options.active && sql.includes("'" + options.active + "'");
        return { count: matches ? 1 : 0 };
      }
      throw new Error(sql);
    },
    all: async (sql: string, limit?: number) => {
      if (sql.includes("FROM task_triggers")) return [schedule];
      if (sql.includes("ROW_NUMBER()")) return [];
      if (sql.includes("FROM task_runs") && sql.includes("status = 'queued'"))
        return queue.slice(0, limit);
      throw new Error(sql);
    },
    run,
    runCounted,
  } as unknown as SqliteDatabase;
  const execute = vi.fn<TaskSchedulerDeps["executeTaskRun"]>().mockResolvedValue(undefined);
  const cancel = vi.fn<TaskSchedulerDeps["cancelActiveRunsForTask"]>().mockResolvedValue(undefined);
  const getModelAvailability = vi
    .fn<() => SchedulerModelAvailability>()
    .mockReturnValue(options.model ?? { availability: "ready" });
  const scheduler = new TaskScheduler({
    db,
    now: () => options.tickAt ?? now,
    getModelAvailability,
    executeTaskRun: execute,
    cancelActiveRunsForTask: cancel,
  });
  const expectSkipped = (id: string, reason: string) => {
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining("status = 'skipped'"),
      reason,
      now,
      now,
      id,
    );
  };
  return { scheduler, run, runCounted, execute, cancel, getModelAvailability, expectSkipped };
};

describe("TaskScheduler claims", () => {
  it.each([
    { active: undefined, expected: ["a", "b", "c"] },
    { active: "running" as const, expected: ["a", "b"] },
    { active: "waiting" as const, expected: ["a", "b", "c"] },
  ])("fills three slots in order with $active already present", async ({ active, expected }) => {
    const { scheduler, execute, runCounted } = fixture(
      [queued("a"), queued("b"), queued("c"), queued("d")],
      { active },
    );
    expect((await scheduler.drainQueue()).started).toBe(expected.length);
    expect(execute.mock.calls.map(([run]) => run.id)).toEqual(expected);
    expect(runCounted).toHaveBeenCalledTimes(expected.length);
  });

  it("loses a conditional claim without launching, projecting or consuming its slot", async () => {
    const { scheduler, execute, runCounted, run } = fixture([
      queued("lost"),
      queued("b"),
      queued("c"),
      queued("d"),
    ]);
    runCounted.mockResolvedValueOnce(0);
    expect((await scheduler.drainQueue()).started).toBe(3);
    expect(runCounted).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("WHERE id = ? AND status = 'queued'"),
      now,
      "lost",
    );
    expect(run).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls.map(([run]) => [run.id, run.status])).toEqual([
      ["b", "running"],
      ["c", "running"],
      ["d", "running"],
    ]);
  });

  it.each(["running", "waiting"] as const)(
    "skips the new occurrence and preserves a %s run",
    async (active) => {
      const f = fixture([queued("new", now)], { active });
      expect(await f.scheduler.drainQueue()).toMatchObject({ started: 0, skippedOverlap: 1 });
      f.expectSkipped("new", "overlap");
      expect(f.cancel).not.toHaveBeenCalled();
      expect(f.runCounted).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("cancels the old run before claiming its replacement under cancel_previous", async () => {
    const f = fixture([queued("new", now)], { active: "running", policy: "cancel_previous" });
    expect(await f.scheduler.drainQueue()).toMatchObject({ started: 1, skippedOverlap: 0 });
    expect(f.cancel).toHaveBeenCalledExactlyOnceWith(trigger.task_id);
    expect(f.cancel).toHaveBeenCalledBefore(f.runCounted);
    expect(f.runCounted).toHaveBeenCalledBefore(f.execute);
  });
});

describe("TaskScheduler misfires", () => {
  it.each([0, 15 * minute])(
    "collapses a week of missed hours to the latest due hour at +%i ms",
    (elapsed) => {
      const overdue = { ...trigger, next_fire_at: now - 7 * 24 * 60 * minute };
      expect(collapseCronWindow(overdue, now + elapsed)).toEqual({
        latestDue: now,
        nextFuture: now + 60 * minute,
      });
    },
  );

  it.each([
    { delay: minute, enqueued: 1, skippedMisfire: 0, status: "queued" },
    { delay: minute + 1, enqueued: 0, skippedMisfire: 1, status: "skipped" },
  ])(
    "records only the latest cron occurrence and advances the timer at +$delay ms",
    async ({ delay, enqueued, skippedMisfire, status }) => {
      const tickAt = now + delay;
      const f = fixture([], { tickAt });
      expect(await f.scheduler.tickTriggers()).toMatchObject({ enqueued, skippedMisfire });
      expect(f.runCounted).toHaveBeenCalledOnce();
      expect(f.runCounted.mock.calls[0]).toEqual(
        expect.arrayContaining([
          expect.stringContaining("INSERT OR IGNORE INTO task_runs"),
          `trigger:hourly:${now}`,
          status,
        ]),
      );
      expect(f.run).toHaveBeenCalledWith(
        expect.stringContaining("SET next_fire_at = ?"),
        now + 60 * minute,
        tickAt,
        tickAt,
        trigger.id,
      );
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("rechecks misfire_grace_ms inclusively at claim time", async () => {
    const f = fixture([queued("expired", now - minute - 1), queued("boundary", now - minute)]);
    expect((await f.scheduler.drainQueue()).started).toBe(1);
    f.expectSkipped("expired", "misfire");
    expect(f.execute.mock.calls[0]?.[0].id).toBe("boundary");
  });
});

describe("TaskScheduler model gate", () => {
  it.each([
    { reason: "rate_limited", retryAt: now + 5 * minute, expected: now + 5 * minute },
    { reason: "daily_limit", retryAt: now + 60 * minute, expected: now + 60 * minute },
    { reason: "unavailable", retryAt: undefined, expected: now + minute },
    { reason: "rate_limited", retryAt: now, expected: now + minute },
    { reason: "unavailable", retryAt: Number.NaN, expected: now + minute },
  ] as const)(
    "defers $reason with retryAt=$retryAt without consuming queued work",
    async ({ reason, retryAt, expected }) => {
      const f = fixture([queued("pending")], {
        model: { availability: "blocked", reason, retryAt },
      });
      expect(await f.scheduler.drainQueue()).toMatchObject({
        blocked: true,
        modelReason: reason,
        started: 0,
        skippedModel: 0,
        retryAt: expected,
      });
      expect(f.run).not.toHaveBeenCalled();
      expect(f.runCounted).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("checks availability again before claim and skips pending work on a permanent failure", async () => {
    const f = fixture([queued("a"), queued("b")], {
      model: { availability: "blocked", reason: "auth_failed" },
      active: "waiting",
    });
    f.getModelAvailability.mockReturnValueOnce({ availability: "ready" });
    expect(await f.scheduler.drainQueue()).toMatchObject({
      blocked: true,
      started: 0,
      skippedModel: 2,
      modelReason: "auth_failed",
      retryAt: null,
    });
    f.expectSkipped("a", "auth_failed");
    f.expectSkipped("b", "auth_failed");
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
  });
});
