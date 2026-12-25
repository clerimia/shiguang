import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  countRunningTaskRuns,
  createTaskRow,
  createTaskRunRow,
  deleteTaskRow,
  getTaskRunRow,
  listTaskRunRows,
  listTasks,
  updateTaskRunStatus,
} from "../src/durable/repos/tasks";
import {
  createTriggerRow,
  getTriggerRow,
  listTriggersForTask,
} from "../src/durable/repos/triggers";
import { migrate, SCHEMA_VERSION } from "../src/durable/schema";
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

  it("migrates legacy v2 DB (timers, crons_json, outbox chat, main_chat) re-entrantly to v3", async () => {
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      // Clear tables created by UserHub constructor so we can simulate a v2 database.
      for (const table of [
        "task_triggers",
        "channel_roots",
        "task_runs",
        "timers",
        "tasks",
        "outbox",
        "bot_profile",
        "schema_migrations",
        "machine_pairings",
        "machine_nodes",
        "artifact_revisions",
        "artifacts",
      ]) {
        await db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      // Simulate a v2 database right before calling migrate().
      await db.exec(
        `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`,
      );
      await db.exec(`INSERT INTO schema_migrations (version, applied_at) VALUES (2, 1000)`);
      await db.exec(`CREATE TABLE bot_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL DEFAULT '',
        avatar_url TEXT, owner_display_name TEXT NOT NULL DEFAULT '我',
        font_scale TEXT NOT NULL DEFAULT 'normal', focus_areas_json TEXT NOT NULL DEFAULT '[]',
        quiet_mode INTEGER NOT NULL DEFAULT 1, briefing_time TEXT NOT NULL DEFAULT '07:30',
        evening_briefing_time TEXT NOT NULL DEFAULT '21:00', timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`);
      await db.exec(
        `INSERT INTO bot_profile (id, created_at, updated_at) VALUES (1, 1000, 1000)`,
      );
      await db.exec(`CREATE TABLE tasks (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued', source TEXT NOT NULL DEFAULT 'user_request',
        source_channel TEXT NOT NULL DEFAULT 'web', crons_json TEXT NOT NULL DEFAULT '[]',
        times_json TEXT NOT NULL DEFAULT '[]', timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        schedule_status TEXT, once INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER,
        latest_run_id TEXT, latest_conclusion_json TEXT, turn_id TEXT, origin_message_id TEXT,
        source_stream_ids_json TEXT NOT NULL DEFAULT '[]',
        source_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        completed_at INTEGER, seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`);
      await db.exec(`CREATE TABLE task_runs (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        session_kind TEXT NOT NULL CHECK (session_kind IN ('main_chat','task','routine_setup','dreaming')),
        conversation_id INTEGER, status TEXT NOT NULL CHECK (status IN ('queued','running','waiting','done','failed','cancelled')),
        trigger_type TEXT NOT NULL DEFAULT 'system', trigger_source TEXT NOT NULL DEFAULT 'manual',
        source_channel TEXT NOT NULL DEFAULT 'web', turn_id TEXT, origin_message_id TEXT,
        conclusion_json TEXT, started_at INTEGER NOT NULL, completed_at INTEGER,
        seen_at INTEGER, updated_at INTEGER NOT NULL
      )`);
      await db.exec(`CREATE TABLE timers (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, task_id TEXT, run_id TEXT,
        due_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', note TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`);
      await db.exec(`CREATE TABLE outbox (
        id TEXT PRIMARY KEY, target_channel TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'web',
        parts_json TEXT NOT NULL DEFAULT '[]', turn_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL DEFAULT 'system', trigger_source TEXT NOT NULL DEFAULT 'system',
        origin_message_id TEXT, is_final INTEGER NOT NULL DEFAULT 1, notified INTEGER NOT NULL DEFAULT 0,
        dispatch_status TEXT NOT NULL DEFAULT 'pending', run_answer_id TEXT, created_at INTEGER NOT NULL
      )`);
      await db.exec(`CREATE TABLE machine_nodes (id TEXT PRIMARY KEY)`);
      await db.exec(`CREATE TABLE artifacts (id TEXT PRIMARY KEY)`);
      await db.exec(`CREATE TABLE artifact_revisions (id TEXT PRIMARY KEY)`);

      await db.run(
        `INSERT INTO tasks (id, kind, title, prompt, status, source, source_channel, crons_json, schedule_status, created_at, updated_at)
         VALUES ('rtn_legacy', 'routine', '旧周期', 'run', 'scheduled', 'routine_schedule', 'feishu', '["0 9 * * *"]', 'active', 1000, 1000)`,
      );
      await db.run(
        `INSERT INTO task_runs (id, task_id, session_kind, status, source_channel, started_at, updated_at)
         VALUES ('run_main', 'rtn_legacy', 'main_chat', 'running', 'web', 1000, 1000),
                ('run_setup', 'rtn_legacy', 'routine_setup', 'done', 'web', 1001, 1001)`,
      );
      await db.run(
        `INSERT INTO timers (id, kind, due_at, status, note, created_at, updated_at)
         VALUES ('tm_legacy', 'follow_up', ?, 'pending', '回访客户', 1000, 1000)`,
        BASE_NOW + 60_000,
      );
      await db.run(
        `INSERT INTO outbox (id, target_channel, channel, parts_json, turn_id, notified, created_at)
         VALUES ('o_web', 'chat', 'web', '[]', 't1', 1, 1000),
                ('o_fs', 'chat', 'feishu', '[]', 't2', 1, 1001)`,
      );

      await migrate(db);
      // Re-running migrate is a safe no-op.
      await migrate(db);

      const ver = await db.get<{ version: number }>(
        `SELECT MAX(version) AS version FROM schema_migrations`,
      );
      expect(ver?.version).toBe(SCHEMA_VERSION);

      const migratedMain = await getTaskRunRow(db, "run_main");
      expect(migratedMain?.session_kind).toBe("channel_root");
      expect(await getTaskRunRow(db, "run_setup")).toBeNull();

      const outboxWeb = await db.get<{ target_channel: string }>(
        `SELECT target_channel FROM outbox WHERE id = 'o_web'`,
      );
      const outboxFs = await db.get<{ target_channel: string }>(
        `SELECT target_channel FROM outbox WHERE id = 'o_fs'`,
      );
      expect(outboxWeb?.target_channel).toBe("chat:web");
      expect(outboxFs?.target_channel).toBe("chat:feishu");

      const rtnTriggers = await listTriggersForTask(db, "rtn_legacy");
      expect(rtnTriggers).toHaveLength(1);
      expect(rtnTriggers[0]?.cron_expr).toBe("0 9 * * *");
      expect(rtnTriggers[0]?.target_channel).toBe("feishu");

      const tmTrigger = await getTriggerRow(db, "trg_mig_tm_legacy");
      expect(tmTrigger?.trigger_kind).toBe("once");
      expect(tmTrigger?.enabled).toBe(1);

      const sysTasks = await db.all<{ id: string }>(
        `SELECT id FROM tasks WHERE is_system = 1 ORDER BY id`,
      );
      expect(sysTasks.map((r) => r.id)).toEqual([
        "sys_companion_diary",
        "sys_dreaming",
        "sys_evening_briefing",
        "sys_morning_briefing",
      ]);
    });
  });
});
