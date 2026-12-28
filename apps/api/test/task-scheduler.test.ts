import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  countRunningTaskRuns,
  createTaskRow,
  createTaskRunRow,
  deleteTaskRow,
  getTaskRow,
  getTaskRunRow,
  listTaskRunRows,
  listTasks,
  parseExecutionContext,
  updateTaskRow,
  updateTaskRunStatus,
} from "../src/durable/repos/tasks";
import { publishArtifactRecord } from "../src/durable/repos/artifacts";
import {
  createTriggerRow,
  getChannelRoot,
  getTriggerRow,
  listTriggersForTask,
} from "../src/durable/repos/triggers";
import { initializeSchema, seedDatabase } from "../src/durable/schema";
import { MAX_CONCURRENT_TASK_RUNS, TaskScheduler } from "../src/durable/task-scheduler";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";

const bindings = env as unknown as Env;
const BASE_NOW = Date.parse("2026-12-24T01:00:00.000Z");

const login = async (): Promise<string> => {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: bindings.APP_PASSCODE }),
    },
    bindings,
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

beforeEach(async () => {
  await reset();
});

describe("RFC-0004 TaskScheduler (Timer -> Inbox -> Scheduler)", () => {
  it("enqueues idempotently by dedupe_key and disables once triggers after firing", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      let now = BASE_NOW;
      const executed: string[] = [];

      const task = await createTaskRow(
        db,
        { kind: "one_off", title: "单次提醒", prompt: "提醒开会", status: "scheduled" },
        now,
      );
      const trigger = await createTriggerRow(
        db,
        {
          taskId: task.id,
          triggerKind: "once",
          fireAt: BASE_NOW + 60_000,
          timezone: "Asia/Shanghai",
          enabled: true,
        },
        now,
      );

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        isModelBlocked: async () => false,
        executeTaskRun: async (run) => {
          executed.push(run.id);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      // Before due time -> nothing happens.
      expect(await scheduler.tickTriggers()).toMatchObject({ enqueued: 0, deduplicated: 0 });

      // Advance past fireAt -> enqueues once and disables the trigger.
      now = BASE_NOW + 65_000;
      expect(await scheduler.tickTriggers()).toMatchObject({ enqueued: 1 });
      expect((await getTriggerRow(db, trigger.id))?.enabled).toBe(0);
      expect((await getTriggerRow(db, trigger.id))?.next_fire_at).toBeNull();

      // Re-enabling at same fire_at and re-ticking deduplicates via dedupe_key.
      await db.run(
        `UPDATE task_triggers SET enabled = 1, next_fire_at = ? WHERE id = ?`,
        BASE_NOW + 60_000,
        trigger.id,
      );
      expect(await scheduler.tickTriggers()).toMatchObject({ enqueued: 0, deduplicated: 1 });

      const drain = await scheduler.drainQueue();
      expect(drain.started).toBe(1);
      expect(executed).toHaveLength(1);
    });
  });

  it("caps concurrent running background task runs at MAX_CONCURRENT_TASK_RUNS (3) FIFO", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      let now = BASE_NOW;
      const started: string[] = [];

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        isModelBlocked: async () => false,
        executeTaskRun: async (run) => {
          started.push(run.task_id);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      const taskIds: string[] = [];
      const runIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        const t = await createTaskRow(
          db,
          { kind: "one_off", title: `任务 ${i}`, prompt: `p${i}`, status: "queued" },
          now + i,
        );
        const r = await createTaskRunRow(
          db,
          { taskId: t.id, sessionKind: "task", status: "queued", plannedAt: now + i },
          now + i,
        );
        taskIds.push(t.id);
        runIds.push(r.id);
      }

      const firstDrain = await scheduler.drainQueue();
      expect(firstDrain.started).toBe(MAX_CONCURRENT_TASK_RUNS);
      expect(await countRunningTaskRuns(db)).toBe(3);
      expect(started).toEqual(taskIds.slice(0, 3));
      expect((await getTaskRunRow(db, runIds[3]!))?.status).toBe("queued");
      expect((await getTaskRunRow(db, runIds[4]!))?.status).toBe("queued");

      // Completing one frees a slot -> promotes task 3.
      await updateTaskRunStatus(db, runIds[0]!, "done", ++now);
      const secondDrain = await scheduler.drainQueue();
      expect(secondDrain.started).toBe(1);
      expect(started).toEqual(taskIds.slice(0, 4));

      // Moving one to waiting also frees a running slot -> promotes task 4.
      await updateTaskRunStatus(db, runIds[1]!, "waiting", ++now);
      const thirdDrain = await scheduler.drainQueue();
      expect(thirdDrain.started).toBe(1);
      expect(started).toEqual(taskIds);
    });
  });

  it("applies overlap=skip when a periodic task already has a running or waiting run", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = BASE_NOW;
      const started: string[] = [];

      const task = await createTaskRow(
        db,
        { kind: "routine", title: "周期巡检", prompt: "巡检", crons: ["0 * * * *"] },
        now,
      );
      const trigger = await createTriggerRow(
        db,
        {
          taskId: task.id,
          triggerKind: "cron",
          cronExpr: "0 * * * *",
          timezone: "UTC",
          overlapPolicy: "skip",
          nextFireAt: BASE_NOW,
        },
        now,
      );

      // Existing waiting run holds overlap guard.
      const existing = await createTaskRunRow(
        db,
        { taskId: task.id, triggerId: trigger.id, sessionKind: "task", status: "waiting" },
        now - 1000,
      );

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        isModelBlocked: async () => false,
        executeTaskRun: async (run) => {
          started.push(run.id);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      expect(await scheduler.tickTriggers()).toMatchObject({ enqueued: 1 });
      const drain = await scheduler.drainQueue();
      expect(drain).toMatchObject({ started: 0, skippedOverlap: 1 });
      expect(started).toHaveLength(0);

      const runs = await listTaskRunRows(db, task.id);
      expect(runs.find((r) => r.skip_reason === "overlap")?.status).toBe("skipped");
      expect((await getTaskRunRow(db, existing.id))?.status).toBe("waiting");
    });
  });

  it("collapses missed cron windows to at most 1 catch-up within grace and skips beyond grace", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);

      const task = await createTaskRow(
        db,
        { kind: "routine", title: "每小时检查", prompt: "check", crons: ["0 * * * *"] },
        BASE_NOW,
      );
      const trigger = await createTriggerRow(
        db,
        {
          taskId: task.id,
          triggerKind: "cron",
          cronExpr: "0 * * * *",
          timezone: "UTC",
          misfireGraceMs: 30 * 60_000,
          nextFireAt: Date.parse("2026-12-24T01:00:00.000Z"),
        },
        BASE_NOW,
      );

      // Jump 5 hours + 10 min (within 30m grace of 06:00) -> max 1 catch-up.
      let now = Date.parse("2026-12-24T06:10:00.000Z");
      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        isModelBlocked: async () => false,
        executeTaskRun: async () => undefined,
        cancelActiveRunsForTask: async () => undefined,
      });

      const first = await scheduler.tickTriggers();
      expect(first).toMatchObject({ enqueued: 1, skippedMisfire: 0 });
      const runsAfterFirst = await listTaskRunRows(db, task.id);
      expect(runsAfterFirst).toHaveLength(1);
      expect(runsAfterFirst[0]?.planned_at).toBe(Date.parse("2026-12-24T06:00:00.000Z"));
      expect((await getTriggerRow(db, trigger.id))?.next_fire_at).toBe(
        Date.parse("2026-12-24T07:00:00.000Z"),
      );

      // Jump past 12:00 to 12:45 (45m > 30m grace) -> skipped with misfire audit.
      now = Date.parse("2026-12-24T12:45:00.000Z");
      const second = await scheduler.tickTriggers();
      expect(second).toMatchObject({ enqueued: 0, skippedMisfire: 1 });
      const runsAfterSecond = await listTaskRunRows(db, task.id);
      expect(runsAfterSecond.find((r) => r.skip_reason === "misfire")?.status).toBe("skipped");
    });
  });

  it("holds queued runs while ModelGuard is blocked and drains once recovered", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      let blocked = true;
      const started: string[] = [];

      const task = await createTaskRow(
        db,
        { kind: "one_off", title: "待恢复任务", prompt: "hello", status: "queued" },
        BASE_NOW,
      );
      const run = await createTaskRunRow(
        db,
        { taskId: task.id, sessionKind: "task", status: "queued" },
        BASE_NOW,
      );

      const scheduler = new TaskScheduler({
        db,
        now: () => BASE_NOW,
        isModelBlocked: async () => blocked,
        executeTaskRun: async (r) => {
          started.push(r.id);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      expect(await scheduler.drainQueue()).toMatchObject({ started: 0, blocked: true });
      expect((await getTaskRunRow(db, run.id))?.status).toBe("queued");

      blocked = false;
      expect(await scheduler.drainQueue()).toMatchObject({ started: 1, blocked: false });
      expect(started).toEqual([run.id]);
    });
  });

  it("protects 4 system rhythm tasks from deletion and syncs them via HTTP/bot profile", async () => {
    const cookie = await login();
    const res = await app.request("/api/tasks", { headers: { cookie } }, bindings);
    expect(res.status).toBe(200);
    const { tasks } = await res.json<{
      tasks: Array<{ id: string; is_system: boolean; triggers: Array<{ trigger_kind: string }> }>;
    }>();
    expect(tasks.map((t) => t.id).sort()).toEqual([
      "sys_companion_diary",
      "sys_dreaming",
      "sys_evening_briefing",
      "sys_morning_briefing",
    ]);
    for (const t of tasks) {
      expect(t.is_system).toBe(true);
      expect(t.triggers.length).toBeGreaterThanOrEqual(1);
      const del = await app.request(
        `/api/tasks/${t.id}`,
        { method: "DELETE", headers: { cookie } },
        bindings,
      );
      expect(del.status).toBe(403);
    }

    const hub = getHub(bindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      expect(await deleteTaskRow(db, "sys_dreaming", BASE_NOW)).toBe(false);
      expect((await listTasks(db)).map((t) => t.id)).toContain("sys_dreaming");
    });

    // Updating bot briefing times syncs the corresponding system rhythm trigger.
    await hub.saveBot({ briefing_time: "08:15", evening_briefing_time: "22:00" });
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const morning = await listTriggersForTask(db, "sys_morning_briefing");
      const evening = await listTriggersForTask(db, "sys_evening_briefing");
      expect(morning[0]?.cron_expr).toBe("15 8 * * *");
      expect(evening[0]?.cron_expr).toBe("0 22 * * *");
    });
  });

  it("enqueues sys_dreaming cron runs as session_kind=dreaming without taking a task slot", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const dueAt = Date.parse("2026-12-24T03:00:00.000Z");
      const now = dueAt + 60_000;
      const executed: Array<{ id: string; session_kind: string }> = [];

      // Fill all 3 background task concurrency slots.
      for (let i = 0; i < MAX_CONCURRENT_TASK_RUNS; i++) {
        const t = await createTaskRow(
          db,
          { kind: "one_off", title: `busy-${i}`, prompt: "busy", status: "running" },
          now,
        );
        await createTaskRunRow(db, { taskId: t.id, sessionKind: "task", status: "running" }, now);
      }

      // Make sys_dreaming cron trigger due.
      await db.run(
        `UPDATE task_triggers SET timezone = 'UTC', next_fire_at = ? WHERE id = 'trg_sys_dreaming'`,
        dueAt,
      );

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        isModelBlocked: async () => false,
        executeTaskRun: async (run) => {
          executed.push({ id: run.id, session_kind: run.session_kind });
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      expect(await scheduler.tickTriggers()).toMatchObject({ enqueued: 1 });
      const runs = await listTaskRunRows(db, "sys_dreaming");
      expect(runs[0]?.session_kind).toBe("dreaming");
      expect(runs[0]?.trigger_type).toBe("dreaming");

      // Dreaming still drains when all 3 task slots are busy, and does not count as a task slot.
      expect(await scheduler.drainQueue()).toMatchObject({ started: 1 });
      expect(executed).toEqual([{ id: runs[0]!.id, session_kind: "dreaming" }]);
      expect(await countRunningTaskRuns(db)).toBe(MAX_CONCURRENT_TASK_RUNS);
    });
  });

  it("seeds four rhythms once and preserves schedules and channel data on reinitialization", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const rhythms = () =>
        db.all<{ id: string; updated_at: number; enabled: number }>(
          `SELECT t.id, t.updated_at, g.enabled, g.next_fire_at
           FROM tasks t LEFT JOIN task_triggers g ON g.task_id = t.id
          WHERE t.is_system = 1 AND t.kind = 'routine' ORDER BY t.id`,
        );
      const initial = await rhythms();
      expect(initial.map((r) => r.id)).toEqual([
        "sys_companion_diary",
        "sys_dreaming",
        "sys_evening_briefing",
        "sys_morning_briefing",
      ]);
      expect(initial.every((r) => r.enabled === 1)).toBe(true);
      await db.run(
        `UPDATE task_triggers SET enabled = 0, next_fire_at = NULL WHERE task_id = 'sys_dreaming'`,
      );
      const paused = await rhythms();

      const routine = await createTaskRow(
        db,
        {
          kind: "routine",
          title: "巡检",
          prompt: "巡检",
          sourceChannel: "feishu",
          crons: ["0 9 * * *"],
        },
        BASE_NOW,
      );
      await createTriggerRow(
        db,
        {
          taskId: routine.id,
          triggerKind: "cron",
          cronExpr: "0 9 * * *",
          targetChannel: "feishu",
        },
        BASE_NOW,
      );
      const reminder = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "回访",
          prompt: "回访客户",
          status: "scheduled",
        },
        BASE_NOW,
      );
      const once = await createTriggerRow(
        db,
        {
          taskId: reminder.id,
          triggerKind: "once",
          fireAt: BASE_NOW + 60_000,
        },
        BASE_NOW,
      );
      const root = await getChannelRoot(db, "web");
      expect(root).not.toBeNull();
      await db.run(
        `INSERT INTO outbox (id, target_channel, channel, turn_id, notified, created_at)
         VALUES ('o_web', 'chat:web', 'web', 't1', 1, 1000),
                ('o_fs', 'chat:feishu', 'feishu', 't2', 1, 1001)`,
      );

      await initializeSchema(db);
      await seedDatabase(db, Date.now() + 60_000);

      expect(await rhythms()).toEqual(paused);
      expect(await getChannelRoot(db, "web")).toEqual(root);
      expect((await getTaskRunRow(db, root!.run_id))?.session_kind).toBe("channel_root");
      expect(
        await db.all(`SELECT target_channel FROM outbox WHERE id IN ('o_web','o_fs') ORDER BY id`),
      ).toEqual([{ target_channel: "chat:feishu" }, { target_channel: "chat:web" }]);
      expect(await listTriggersForTask(db, routine.id)).toMatchObject([
        { cron_expr: "0 9 * * *", target_channel: "feishu" },
      ]);
      expect(await getTriggerRow(db, once.id)).toMatchObject({ trigger_kind: "once", enabled: 1 });
    });
  });

  it("skips manual_fix without backlog, folds transient_block to latest cycle, and checks grace on recovery", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      let now = Date.parse("2026-12-24T01:00:00.000Z");
      let gate:
        | { status: "ready" }
        | { status: "manual_fix"; reason: "not_configured" | "auth_failed" }
        | { status: "transient_block"; reason: "rate_limited" } = {
        status: "manual_fix",
        reason: "not_configured",
      };
      const started: string[] = [];

      const task = await createTaskRow(
        db,
        { kind: "routine", title: "门控任务", prompt: "g", crons: ["0 * * * *"] },
        now,
      );
      await createTriggerRow(
        db,
        {
          taskId: task.id,
          triggerKind: "cron",
          cronExpr: "0 * * * *",
          timezone: "UTC",
          misfireGraceMs: 30 * 60_000,
          nextFireAt: now,
        },
        now,
      );

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        getModelGate: async () => gate,
        executeTaskRun: async (r) => {
          started.push(r.id);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      const manualTick = await scheduler.tickTriggers();
      expect(manualTick.skippedModelUnavailable).toBe(1);
      expect(manualTick.enqueued).toBe(0);

      gate = { status: "transient_block", reason: "rate_limited" };
      now += 3_600_000;
      await scheduler.tickTriggers();
      const run1 = (await listTaskRunRows(db, task.id)).find((r) => r.status === "queued")!;
      now += 3_600_000;
      await scheduler.tickTriggers();
      expect((await getTaskRunRow(db, run1.id))?.skip_reason).toBe("superseded");

      const run2 = (await listTaskRunRows(db, task.id)).find((r) => r.status === "queued")!;
      expect(await scheduler.skipQueuedModelRuns("auth_failed")).toBe(1);
      expect(await getTaskRunRow(db, run2.id)).toMatchObject({
        status: "skipped",
        skip_reason: "auth_failed",
      });
      expect(started).toHaveLength(0);
    });
  });

  it.each([
    ["once", []],
    ["cron", ["node_at_enqueue"]],
  ] as const)(
    "freezes %s run authorization without artifact refs and changes it only on explicit reply",
    async (kind, initialIds) => {
      const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
      await runInDurableObject(stub, async (instance, state) => {
        await instance.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const task = await createTaskRow(
          db,
          {
            kind: "routine",
            title: "Scheduled task",
            prompt: "Initial instruction",
            authorizedMachineIds: [...initialIds],
          },
          BASE_NOW,
        );
        await createTriggerRow(
          db,
          {
            taskId: task.id,
            ...(kind === "once"
              ? { triggerKind: kind, fireAt: BASE_NOW }
              : { triggerKind: kind, cronExpr: "0 * * * *", nextFireAt: BASE_NOW }),
            timezone: "UTC",
          },
          BASE_NOW,
        );

        let gateChecks = 0;
        const started: Array<{ ids: string[] | undefined; prompt: string }> = [];
        const scheduler = new TaskScheduler({
          db,
          now: () => BASE_NOW,
          getModelGate: async () => {
            // tick, drain entry, then immediately after reading the queued run.
            if (++gateChecks === 3) await beforeClaim();
            return { status: "ready" };
          },
          executeTaskRun: async (run, taskRow) => {
            started.push({
              ids: parseExecutionContext(run.execution_context_json).authorized_machine_ids,
              prompt: taskRow.prompt,
            });
          },
          cancelActiveRunsForTask: async () => undefined,
        });
        expect(await scheduler.tickTriggers()).toMatchObject({ enqueued: 1 });
        const [queued] = await listTaskRunRows(db, task.id);
        const frozenIds = async () =>
          parseExecutionContext((await getTaskRunRow(db, queued!.id))!.execution_context_json)
            .authorized_machine_ids;
        const taskIds = async () =>
          JSON.parse((await getTaskRow(db, task.id))!.authorized_machine_ids_json);
        expect(await frozenIds()).toEqual(initialIds);

        // Changing the rule for future runs must not leak into the already queued run.
        await updateTaskRow(db, task.id, { authorized_machine_ids: ["node_for_future"] }, BASE_NOW);
        expect(
          await instance.replyToTask(task.id, { text: "Continue", strategy: "steer" }),
        ).toMatchObject({ ok: true });
        expect(await frozenIds()).toEqual(initialIds);
        expect(await taskIds()).toEqual(["node_for_future"]);

        expect(
          await instance.replyToTask(task.id, {
            text: "Use another node",
            strategy: "steer",
            authorized_machine_ids: ["node_from_reply"],
          }),
        ).toMatchObject({ ok: true });
        expect(await frozenIds()).toEqual(["node_from_reply"]);
        expect(await taskIds()).toEqual(["node_from_reply"]);

        const beforeClaim = async () => {
          expect(
            await instance.replyToTask(task.id, {
              text: "Use no servers",
              strategy: "steer",
              authorized_machine_ids: [],
            }),
          ).toMatchObject({ ok: true });
          expect(await frozenIds()).toEqual([]);
          expect(await taskIds()).toEqual([]);
          await updateTaskRow(
            db,
            task.id,
            { authorized_machine_ids: ["node_for_future"] },
            BASE_NOW,
          );
        };
        expect(await scheduler.drainQueue()).toMatchObject({ started: 1 });
        expect(started).toEqual([{ ids: [], prompt: expect.stringContaining("Use no servers") }]);
      });
    },
  );

  it("freezes observed_heads, source_artifact_refs, and authorized_machine_ids at enqueue for scheduled routines", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      let now = BASE_NOW;

      const v1 = await publishArtifactRecord(
        db,
        {
          title: "spec",
          type: "document",
          contentText: "v1 body",
          sizeBytes: 7,
        },
        now,
      );

      const task = await createTaskRow(
        db,
        {
          kind: "routine",
          title: "定期审阅",
          prompt: "review",
          crons: ["0 * * * *"],
          sourceArtifactRefs: [{ artifact_id: v1.artifact.id, version: 1 }],
          authorizedMachineIds: ["node_alpha"],
        },
        now,
      );
      await createTriggerRow(
        db,
        {
          taskId: task.id,
          triggerKind: "cron",
          cronExpr: "0 * * * *",
          timezone: "UTC",
          misfireGraceMs: 30 * 60_000,
          nextFireAt: now + 60_000,
        },
        now,
      );

      let dequeuedCtx: ReturnType<typeof parseExecutionContext> | null = null;
      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        isModelBlocked: async () => false,
        executeTaskRun: async (run) => {
          dequeuedCtx = parseExecutionContext(run.execution_context_json);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      // Enqueue while artifact head is v1.
      now += 65_000;
      expect(await scheduler.tickTriggers()).toMatchObject({ enqueued: 1 });

      // Publish v2 BEFORE drainQueue runs.
      await publishArtifactRecord(
        db,
        {
          artifactId: v1.artifact.id,
          baseVersion: 1,
          expectedCurrentVersion: 1,
          title: "spec",
          type: "document",
          contentText: "v2 body",
          sizeBytes: 7,
        },
        now + 1000,
      );

      expect(
        await instance.replyToTask(task.id, {
          text: "Continue from the same version",
          strategy: "steer",
          source_artifact_refs: [{ artifact_id: v1.artifact.id, version: 1 }],
        }),
      ).toMatchObject({ ok: true });
      expect(await scheduler.drainQueue()).toMatchObject({ started: 1 });
      expect(dequeuedCtx).toEqual({
        source_artifact_refs: [{ artifact_id: v1.artifact.id, version: 1 }],
        authorized_machine_ids: ["node_alpha"],
        observed_heads: { [v1.artifact.id]: 1 },
      });
    });
  });
});
