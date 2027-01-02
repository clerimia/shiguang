import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it as rawIt, vi } from "vitest";
import { initializeSchema, seedDatabase } from "../src/durable/schema";
import { TaskScheduler, type SchedulerModelAvailability } from "../src/durable/task-scheduler";
import {
  enqueueTaskRunIdempotent,
  type TaskRow,
  type TaskRunRow,
} from "../src/durable/repos/tasks";
import {
  createTriggerRow,
  deleteTriggerRow,
  getTriggerRow,
  updateTriggerRow,
} from "../src/durable/repos/triggers";
import type { Env } from "../src/env";

const { USER_HUB } = env as unknown as Env;
let activeDb: DurableObjectSqliteDatabase;

beforeEach(async () => {
  await reset();
});

const runInHub = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const stub = USER_HUB.get(USER_HUB.newUniqueId());
  return runInDurableObject(stub, async (instance, state) => {
    await instance.bootstrap();
    activeDb = new DurableObjectSqliteDatabase(state.storage);
    return fn();
  });
};

const it = ((name: string, fn: (...args: unknown[]) => unknown, timeout?: number) =>
  rawIt(
    name,
    async (...args: unknown[]) => {
      await runInHub(() => fn(...args));
    },
    timeout,
  )) as unknown as typeof rawIt;
it.each = ((cases: readonly unknown[]) => {
  const each = rawIt.each(cases as never);
  return ((name: string, fn: (...args: unknown[]) => unknown, timeout?: number) =>
    each(
      name,
      async (...args: unknown[]) => {
        await runInHub(() => fn(...args));
      },
      timeout,
    )) as unknown as ReturnType<typeof rawIt.each>;
}) as unknown as typeof rawIt.each;

const minute = 60_000;
const start = Date.UTC(2026, 0, 1, 8);
const taskId = "sys_morning_briefing";
const ready = { availability: "ready" } as const;
const missing = { availability: "unconfigured" } as const;
const temporary = {
  availability: "blocked",
  reason: "rate_limited",
  retryAt: start + 10 * minute,
} as const;

const fixture = async (initial: SchedulerModelAvailability) => {
  const db = activeDb;
  await initializeSchema(db);
  await seedDatabase(db, start);
  await db.exec("DELETE FROM task_triggers");
  const state = { now: start, model: initial };
  const getModelAvailability = vi.fn(async () => state.model);
  const isModelBlocked = vi.fn(async () => false);
  const executeTaskRun = vi.fn(async (_run: TaskRunRow, _task: TaskRow) => {});
  const cancelActiveRunsForTask = vi.fn(async () => {});
  const deps = {
    db,
    now: () => state.now,
    getModelAvailability,
    isModelBlocked,
    executeTaskRun,
    cancelActiveRunsForTask,
  };
  const schedule = (id: string, kind: "once" | "cron" = "cron", grace = 30 * minute) =>
    createTriggerRow(
      db,
      {
        id,
        taskId,
        triggerKind: kind,
        timezone: "UTC",
        cronExpr: kind === "cron" ? "* * * * *" : null,
        fireAt: kind === "once" ? start : null,
        nextFireAt: start,
        misfireGraceMs: grace,
      },
      start,
    );
  const manual = async (id: string) =>
    enqueueTaskRunIdempotent(
      db,
      {
        id,
        taskId,
        sessionKind: "task",
        triggerType: "background_task",
        plannedAt: start,
      },
      start,
    );
  const runs = () =>
    db.all<TaskRunRow>("SELECT * FROM task_runs WHERE task_id = ? ORDER BY planned_at, id", taskId);
  return { ...deps, deps, scheduler: new TaskScheduler(deps), state, schedule, manual, runs };
};

describe("model availability at the timer and claim boundaries", () => {
  it("retires older pending work even if repaired between the hard-skip tick and drain", async () => {
    const f = await fixture(temporary);
    await f.schedule("cron");
    await f.schedule("once", "once");
    await f.scheduler.tickTriggers();
    await f.manual("manual");
    f.state.now += minute;
    f.state.model = missing;
    await f.scheduler.tickTriggers();
    f.state.model = ready;
    await f.scheduler.drainQueue();
    const rows = await f.runs();
    expect(rows.map((r) => r.status)).toEqual(Array(4).fill("skipped"));
    expect(rows.every((r) => r.skip_reason === "not_configured")).toBe(true);
    expect(f.executeTaskRun).not.toHaveBeenCalled();
  });

  it("gets past a full page of expired plans to claim a manual run on the same wake", async () => {
    const f = await fixture(temporary);
    for (let i = 0; i < 23; i++) await f.schedule(`t-${i}`, "once", minute);
    await f.scheduler.tickTriggers();
    f.state.now += 2 * minute;
    await enqueueTaskRunIdempotent(
      f.db,
      {
        id: "still-valid",
        taskId,
        triggerType: "background_task",
        plannedAt: f.state.now,
      },
      f.state.now,
    );
    f.state.model = ready;
    await f.scheduler.drainQueue();
    expect(f.executeTaskRun.mock.calls.map(([run]) => run.id)).toEqual(["still-valid"]);
    expect((await f.runs()).filter((r) => r.skip_reason === "misfire")).toHaveLength(23);
  });

  it("does not claim a stale cycle when recovery precedes the next due timer sweep", async () => {
    const f = await fixture(temporary);
    await f.schedule("cron");
    await f.scheduler.tickTriggers();
    f.state.now += 5 * minute;
    f.state.model = ready;
    await f.scheduler.drainQueue();
    await f.scheduler.tickTriggers();
    await f.scheduler.drainQueue();
    expect(f.executeTaskRun.mock.calls.map(([run]) => run.planned_at)).toEqual([f.state.now]);
  });

  it("does not requeue a claim across a recovery freeze", async () => {
    const f = await fixture(ready);
    await f.manual("frozen");
    let active = true;
    const scheduler = new TaskScheduler({
      ...f.deps,
      guard: {
        capture: () => 1,
        isActive: () => active,
        runIfActive: async (_, work) => {
          if (!active) return { ok: false };
          return { ok: true, value: await f.db.transaction(work) };
        },
      },
      getModelAvailability: async () => {
        if ((await f.runs())[0]?.status !== "running") return ready;
        active = false;
        return temporary;
      },
    });
    await scheduler.drainQueue();
    expect(active).toBe(false);
    expect(await f.runs()).toMatchObject([{ id: "frozen", status: "running" }]);
    expect(f.executeTaskRun).not.toHaveBeenCalled();
  });

  it.each(["misfire", "overlap", "resume"])(
    "rechecks %s after a post-claim model deferral",
    async (action) => {
      const f = await fixture(ready);
      await f.schedule("once", "once", action === "misfire" ? minute : 30 * minute);
      await f.scheduler.tickTriggers();
      const [run] = await f.runs();
      f.getModelAvailability.mockImplementation(async () => {
        if ((await f.runs())[0]?.status !== "running") return ready;
        f.getModelAvailability.mockResolvedValue(ready);
        return temporary;
      });
      expect(await f.scheduler.drainQueue()).toMatchObject({
        started: 0,
        blocked: true,
        retryAt: temporary.retryAt,
        modelReason: "rate_limited",
      });
      expect(f.executeTaskRun).not.toHaveBeenCalled();
      expect(await f.runs()).toMatchObject([
        { id: run!.id, status: "queued", conversation_id: null },
      ]);
      f.state.now = temporary.retryAt;
      if (action === "overlap") {
        await f.manual("approval");
        await f.db.run("UPDATE task_runs SET status = 'waiting' WHERE id = 'approval'");
      }
      await f.scheduler.drainQueue();
      if (action === "resume") {
        expect(f.executeTaskRun.mock.calls.map(([row]) => row.id)).toEqual([run!.id]);
      } else {
        expect(f.executeTaskRun).not.toHaveBeenCalled();
        expect((await f.runs()).find((row) => row.id === run!.id)).toMatchObject({
          status: "skipped",
          skip_reason: action,
        });
      }
    },
  );

  it("does not cancel an active run if a snapshot changes before cancel_previous", async () => {
    const f = await fixture(ready);
    await f.schedule("cron");
    await updateTriggerRow(f.db, "cron", { overlapPolicy: "cancel_previous" }, start);
    await f.scheduler.tickTriggers();
    await f.manual("approval");
    await f.db.run("UPDATE task_runs SET status = 'waiting' WHERE id = 'approval'");
    f.getModelAvailability.mockResolvedValueOnce(ready).mockResolvedValueOnce(temporary);
    const result = await f.scheduler.drainQueue();
    expect(result.retryAt).toBe(temporary.retryAt);
    expect(f.cancelActiveRunsForTask).not.toHaveBeenCalled();
    expect(f.executeTaskRun).not.toHaveBeenCalled();
  });

  it("keeps the legacy boolean guard temporary until UserHub injects availability", async () => {
    const f = await fixture(ready);
    const legacy = new TaskScheduler({ ...f.deps, getModelAvailability: undefined });
    f.isModelBlocked.mockResolvedValue(true);
    await f.schedule("once", "once");
    await legacy.tickTriggers();
    const result = await legacy.drainQueue();
    expect(result.blocked).toBe(true);
    expect(result.retryAt).toBeGreaterThan(start);
    expect((await f.runs())[0]?.status).toBe("queued");
    f.isModelBlocked.mockResolvedValue(false);
    await legacy.drainQueue();
    expect(f.executeTaskRun).toHaveBeenCalledTimes(1);
  });

  it("rolls back both audit and advancement if the schedule summary fails", async () => {
    const f = await fixture(missing);
    await f.schedule("cron");
    await f.db.exec(`CREATE TRIGGER reject_summary BEFORE UPDATE OF next_run_at ON tasks
      BEGIN SELECT RAISE(ABORT, 'summary unavailable'); END`);
    await expect(f.scheduler.tickTriggers()).rejects.toThrow("summary unavailable");
    expect(await f.runs()).toHaveLength(0);
    expect((await getTriggerRow(f.db, "cron"))?.next_fire_at).toBe(start);
    await f.db.exec("DROP TRIGGER reject_summary");
    expect((await f.scheduler.tickTriggers()).skippedModel).toBe(1);
  });

  it("keeps only the latest pending plan per trigger even before the queue drains", async () => {
    const f = await fixture(temporary);
    await f.schedule("a");
    await f.schedule("b");
    await f.scheduler.tickTriggers();
    f.state.now += 2 * minute;
    await f.scheduler.tickTriggers();
    const rows = await f.runs();
    expect(rows.map((r) => r.status)).toEqual(["skipped", "skipped", "queued", "queued"]);
    expect(
      rows
        .filter((r) => r.status === "queued")
        .map((r) => r.trigger_id)
        .sort(),
    ).toEqual(["a", "b"]);
    expect(rows.slice(0, 2).every((r) => r.skip_reason === "superseded")).toBe(true);
  });

  it("collapses a persisted backlog beyond one scheduler page during backoff", async () => {
    const f = await fixture(temporary);
    await f.schedule("cron");
    for (let n = 24; n >= 0; n--) {
      const plannedAt = start - n * minute;
      await enqueueTaskRunIdempotent(
        f.db,
        {
          taskId,
          triggerId: "cron",
          dedupeKey: `trigger:cron:${plannedAt}`,
          triggerType: "routine_schedule",
          plannedAt,
        },
        plannedAt,
      );
    }
    await f.scheduler.drainQueue();
    expect((await f.runs()).filter((r) => r.status === "queued").map((r) => r.planned_at)).toEqual([
      start,
    ]);
    f.state.model = ready;
    await f.scheduler.drainQueue();
    expect(f.executeTaskRun.mock.calls.map(([run]) => run.planned_at)).toEqual([start]);
  });

  it("keeps a delayed cron's timing note local to that execution", async () => {
    const f = await fixture(ready);
    await f.schedule("cron");
    f.state.now += 7 * minute + 15_000;
    await f.scheduler.tickTriggers();
    await f.scheduler.drainQueue();
    const planned = start + 7 * minute;
    expect(f.executeTaskRun.mock.calls[0]?.[1].prompt).toContain(
      `Late: scheduled=${new Date(planned).toISOString()} actual=${new Date(f.state.now).toISOString()}`,
    );
    const task = await f.db.get<{ prompt: string }>(
      "SELECT prompt FROM tasks WHERE id = ?",
      taskId,
    );
    expect(task?.prompt).not.toContain("Late:");
  });

  it("does not probe on an approval-only wake or create a retry without pending work", async () => {
    const f = await fixture(missing);
    await f.scheduler.tickTriggers();
    const result = await f.scheduler.drainQueue();
    expect(f.isModelBlocked).not.toHaveBeenCalled();
    expect(f.getModelAvailability).not.toHaveBeenCalled();
    expect(await f.scheduler.nextAlarmAt(start, result)).toBe(start);
  });

  it("backs off without spinning when a provider omits a usable recovery timestamp", async () => {
    const f = await fixture({ ...temporary, retryAt: start - 1 });
    await f.manual("pending");
    const result = await f.scheduler.drainQueue();
    expect(result.retryAt).toBeGreaterThan(start);
    expect(f.executeTaskRun).not.toHaveBeenCalled();
  });

  it("respects an explicit disable after automatic once consumption", async () => {
    const f = await fixture(temporary);
    await f.schedule("once", "once");
    await f.scheduler.tickTriggers();
    await updateTriggerRow(f.db, "once", { enabled: false }, start);
    f.state.model = ready;
    await f.scheduler.drainQueue();
    expect(f.executeTaskRun).not.toHaveBeenCalled();
    expect((await f.runs())[0]?.status).toBe("skipped");
  });

  it.each([
    [missing, "not_configured"],
    [{ availability: "unverified" }, "unverified"],
    [{ availability: "blocked", reason: "auth_failed" }, "auth_failed"],
    [{ availability: "blocked", reason: "invalid_model" }, "invalid_model"],
    [{ availability: "blocked", reason: "insufficient_balance" }, "insufficient_balance"],
  ] as const)("audits %s once per plan, advances cron and ends once", async (model, reason) => {
    const f = await fixture(model);
    await f.schedule("cron");
    await f.schedule("once", "once");
    expect(await f.scheduler.tickTriggers()).toMatchObject({ enqueued: 0, skippedModel: 2 });
    expect(await getTriggerRow(f.db, "cron")).toMatchObject({
      enabled: 1,
      next_fire_at: start + minute,
    });
    expect(await getTriggerRow(f.db, "once")).toMatchObject({ enabled: 0, next_fire_at: null });
    await f.db.run("UPDATE task_triggers SET enabled = 1, next_fire_at = ?", start);
    f.state.model = ready;
    expect((await f.scheduler.tickTriggers()).deduplicated).toBe(2);
    await f.scheduler.drainQueue();
    const rows = await f.runs();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        status: "skipped",
        skip_reason: reason,
        dedupe_key: `trigger:${row.trigger_id}:${start}`,
      });
    }
    expect(f.executeTaskRun).not.toHaveBeenCalled();
    expect(f.isModelBlocked).not.toHaveBeenCalled();
  });

  it("terminates the entire pending queue on loss of configuration and preserves approvals", async () => {
    const f = await fixture(ready);
    for (let i = 0; i < 25; i++) await f.manual(`pending-${i}`);
    await f.manual("approval");
    await f.db.run("UPDATE task_runs SET status = 'waiting' WHERE id = 'approval'");
    f.state.model = missing;
    const result = await f.scheduler.drainQueue();
    expect(result).toMatchObject({
      skippedModel: 25,
      modelReason: "not_configured",
      retryAt: null,
    });
    expect(await f.scheduler.nextAlarmAt(start + 1000, result)).toBe(start + 1000);
    expect(await f.scheduler.nextAlarmAt(null, result)).toBeNull();
    expect((await f.runs()).filter((r) => r.skip_reason === "not_configured")).toHaveLength(25);
    expect((await f.runs()).find((r) => r.id === "approval")?.status).toBe("waiting");
    f.state.model = ready;
    await f.scheduler.drainQueue();
    expect(f.executeTaskRun).not.toHaveBeenCalled();
    expect(f.cancelActiveRunsForTask).not.toHaveBeenCalled();
    expect(f.isModelBlocked).not.toHaveBeenCalled();
  });

  it.each(["rate_limited", "unavailable", "daily_limit"] as const)(
    "backs off %s across ticks and starts only the latest cycle after restart",
    async (reason) => {
      const f = await fixture({ ...temporary, reason });
      await f.schedule("cron");
      for (const n of [0, 1, 9]) {
        f.state.now = start + n * minute;
        await f.scheduler.tickTriggers();
        const result = await f.scheduler.drainQueue();
        expect(result).toMatchObject({
          blocked: true,
          modelReason: reason,
          retryAt: temporary.retryAt,
        });
        expect(await f.scheduler.nextAlarmAt(start + n * minute + 1, result)).toBe(f.state.now + 1);
        expect(await f.scheduler.nextAlarmAt(null, result)).toBe(f.state.now + minute);
        expect((await f.runs()).filter((r) => r.status === "queued")).toHaveLength(1);
      }
      expect(f.executeTaskRun).not.toHaveBeenCalled();
      expect((await f.runs()).map((r) => r.status)).toEqual(["skipped", "skipped", "queued"]);
      f.state.model = ready;
      f.state.now = temporary.retryAt;
      const resumed = new TaskScheduler(f.deps);
      await resumed.tickTriggers();
      await resumed.drainQueue();
      await resumed.drainQueue();
      expect(f.executeTaskRun).toHaveBeenCalledTimes(1);
      expect(f.executeTaskRun.mock.calls[0]?.[0].planned_at).toBe(temporary.retryAt);
    },
  );

  it.each(["once", "cron"] as const)("skips a previously queued %s outside grace", async (kind) => {
    const f = await fixture(temporary);
    await f.schedule("t", kind, minute);
    await f.scheduler.tickTriggers();
    f.state.now += minute + 1;
    f.state.model = ready;
    await f.scheduler.drainQueue();
    expect((await f.runs())[0]).toMatchObject({ status: "skipped", skip_reason: "misfire" });
    expect(f.executeTaskRun).not.toHaveBeenCalled();
  });

  it("audits an already expired once on first observation", async () => {
    const f = await fixture(ready);
    await f.schedule("old", "once", minute);
    f.state.now += minute + 1;
    expect((await f.scheduler.tickTriggers()).skippedMisfire).toBe(1);
    expect((await f.runs())[0]).toMatchObject({ status: "skipped", skip_reason: "misfire" });
  });

  it("keeps a consumed once eligible through the grace boundary and honors an earlier approval", async () => {
    const f = await fixture(temporary);
    await f.schedule("t", "once", 10 * minute);
    await f.scheduler.tickTriggers();
    const result = await f.scheduler.drainQueue();
    expect(await f.scheduler.nextAlarmAt(null, result)).toBe(temporary.retryAt);
    expect(await f.scheduler.nextAlarmAt(start + minute, result)).toBe(start + minute);
    f.state.model = ready;
    f.state.now = temporary.retryAt;
    await f.scheduler.drainQueue();
    await f.scheduler.drainQueue();
    expect(f.executeTaskRun).toHaveBeenCalledTimes(1);
  });

  it.each(["pause", "delete", "reschedule"] as const)(
    "revalidates %s before claiming",
    async (action) => {
      const f = await fixture(temporary);
      await f.schedule("t", action === "pause" ? "cron" : "once");
      await f.scheduler.tickTriggers();
      if (action === "pause") await updateTriggerRow(f.db, "t", { enabled: false }, start);
      if (action === "delete") await deleteTriggerRow(f.db, "t");
      if (action === "reschedule")
        await updateTriggerRow(f.db, "t", { fireAt: start + minute, enabled: true }, start);
      f.state.model = ready;
      await f.scheduler.drainQueue();
      expect(f.executeTaskRun).not.toHaveBeenCalled();
      expect((await f.runs())[0]?.status).toBe("skipped");
    },
  );

  it("rechecks availability immediately before claiming, including manual work", async () => {
    const f = await fixture(missing);
    await f.manual("pending");
    f.getModelAvailability.mockResolvedValueOnce(ready);
    await f.scheduler.drainQueue();
    expect((await f.runs())[0]).toMatchObject({ status: "skipped", skip_reason: "not_configured" });
    expect(f.executeTaskRun).not.toHaveBeenCalled();
  });

  it("leaves a waiting approval intact on overlap after recovery", async () => {
    const f = await fixture(temporary);
    await f.schedule("cron");
    await f.scheduler.tickTriggers();
    await f.manual("approval");
    await f.db.run("UPDATE task_runs SET status = 'waiting' WHERE id = 'approval'");
    await f.scheduler.drainQueue();
    f.state.model = ready;
    expect((await f.scheduler.drainQueue()).skippedOverlap).toBe(1);
    expect(f.cancelActiveRunsForTask).not.toHaveBeenCalled();
    expect(f.executeTaskRun).not.toHaveBeenCalled();
    expect((await f.runs()).find((r) => r.id === "approval")?.status).toBe("waiting");
  });

  it("does not coalesce manual work or replay failed, cancelled or skipped runs", async () => {
    const f = await fixture(temporary);
    for (const status of ["failed", "cancelled", "skipped", "done"]) {
      await f.manual(status);
      await f.db.run("UPDATE task_runs SET status = ? WHERE id = ?", status, status);
    }
    for (let i = 0; i < 5; i++) await f.manual(`manual-${i}`);
    await f.scheduler.drainQueue();
    expect(f.executeTaskRun).not.toHaveBeenCalled();
    f.state.model = ready;
    expect((await f.scheduler.drainQueue()).started).toBe(3);
    expect((await f.runs()).filter((r) => r.status === "queued")).toHaveLength(2);
    await f.db.run("UPDATE task_runs SET status = 'done' WHERE status = 'running'");
    expect((await f.scheduler.drainQueue()).started).toBe(2);
    expect(f.executeTaskRun.mock.calls.map(([run]) => run.id).sort()).toEqual([
      "manual-0",
      "manual-1",
      "manual-2",
      "manual-3",
      "manual-4",
    ]);
  });
});
