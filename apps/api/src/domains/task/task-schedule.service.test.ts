import { describe, expect, it, vi } from "vitest";
import type { SqliteExecutor, SqliteValue } from "../../durable/sqlite";
import { TaskScheduleService, type TaskScheduleServiceDeps } from "./task-schedule.service";
import type { TaskRow } from "../../durable/repos/tasks";
import type { TaskTriggerRow } from "../../durable/repos/triggers";

const BASE_TIME = Date.parse("2027-01-02T01:00:00.000Z");

const makeTaskRow = (overrides: Partial<TaskRow> = {}): TaskRow => ({
  id: "rtn_1",
  kind: "routine",
  title: "测试例行",
  prompt: "检查状态",
  status: "scheduled",
  source: "routine_schedule",
  source_channel: "web",
  origin_channel: "web",
  target_channel: "web",
  effort: "medium",
  is_system: 0,
  expected_outputs_json: "[]",
  crons_json: '["0 9 * * *"]',
  times_json: "[]",
  timezone: "Asia/Shanghai",
  schedule_status: "active",
  once: 0,
  next_run_at: BASE_TIME + 3_600_000,
  latest_run_id: null,
  latest_conclusion_json: null,
  turn_id: null,
  origin_message_id: null,
  source_moment_ids_json: "[]",
  source_artifact_refs_json: "[]",
  authorized_machine_id: null,
  authorized_machine_role: null,
  memory_import_path: null,
  memory_import_attachment_refs_json: "[]",
  completed_at: null,
  seen_at: null,
  created_at: BASE_TIME,
  updated_at: BASE_TIME,
  ...overrides,
});

const makeTriggerRow = (overrides: Partial<TaskTriggerRow> = {}): TaskTriggerRow => ({
  id: "trg_1",
  task_id: "rtn_1",
  trigger_kind: "cron",
  cron_expr: "0 9 * * *",
  fire_at: null,
  timezone: "Asia/Shanghai",
  target_channel: "web",
  enabled: 1,
  overlap_policy: "skip",
  misfire_grace_ms: 1_800_000,
  next_fire_at: BASE_TIME + 3_600_000,
  last_fired_at: null,
  created_at: BASE_TIME,
  updated_at: BASE_TIME,
  ...overrides,
});

const createMockHarness = () => {
  const tasks = new Map<string, TaskRow>();
  const triggers = new Map<string, TaskTriggerRow>();
  const events: string[] = [];

  const runCounted = async (sql: string, ...params: SqliteValue[]): Promise<number> => {
    const q = sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("INSERT INTO tasks")) {
      events.push("insertTask");
      const id = String(params[0]);
      tasks.set(
        id,
        makeTaskRow({
          id,
          kind: params[1] as TaskRow["kind"],
          title: String(params[2]),
          prompt: String(params[3]),
          status: params[4] as TaskRow["status"],
          source: params[5] as TaskRow["source"],
          crons_json: String(params[12]),
          timezone: String(params[14]),
          once: Number(params[16]),
        }),
      );
      return 1;
    }
    if (q.startsWith("INSERT INTO task_triggers")) {
      events.push("insertTrigger");
      const id = String(params[0]);
      triggers.set(
        id,
        makeTriggerRow({
          id,
          task_id: String(params[1]),
          trigger_kind: params[2] as TaskTriggerRow["trigger_kind"],
          cron_expr: params[3] === null ? null : String(params[3]),
          fire_at: params[4] === null ? null : Number(params[4]),
          timezone: String(params[5]),
          target_channel: params[6] as TaskTriggerRow["target_channel"],
          enabled: Number(params[7]),
        }),
      );
      return 1;
    }
    if (q.startsWith("UPDATE task_triggers SET")) {
      events.push("updateTrigger");
      const id = String(params[10]);
      const existing = triggers.get(id);
      if (existing) {
        existing.trigger_kind = params[0] as TaskTriggerRow["trigger_kind"];
        existing.cron_expr = params[1] === null ? null : String(params[1]);
        existing.fire_at = params[2] === null ? null : Number(params[2]);
        existing.timezone = String(params[3]);
        existing.target_channel = params[4] as TaskTriggerRow["target_channel"];
        existing.enabled = Number(params[5]);
        existing.overlap_policy = params[6] as TaskTriggerRow["overlap_policy"];
        existing.misfire_grace_ms = Number(params[7]);
        existing.next_fire_at = params[8] === null ? null : Number(params[8]);
        existing.updated_at = Number(params[9]);
      }
      return existing ? 1 : 0;
    }
    if (q.startsWith("UPDATE tasks SET title =")) {
      events.push("updateTask");
      return 1;
    }
    if (q.startsWith("UPDATE tasks SET crons_json =")) {
      events.push("syncSummary");
      return 1;
    }
    if (q.startsWith("DELETE FROM task_triggers WHERE id = ?")) {
      events.push("deleteTrigger");
      return triggers.delete(String(params[0])) ? 1 : 0;
    }
    if (q.startsWith("DELETE FROM tasks WHERE id = ?")) {
      events.push("deleteTask");
      return tasks.delete(String(params[0])) ? 1 : 0;
    }
    return 0;
  };

  const all = async <T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> => {
    const q = sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("SELECT * FROM tasks WHERE id = ?")) {
      const row = tasks.get(String(params[0]));
      return (row ? [{ ...row }] : []) as unknown as T[];
    }
    if (q.startsWith("SELECT * FROM task_triggers WHERE id = ?")) {
      const row = triggers.get(String(params[0]));
      return (row ? [{ ...row }] : []) as unknown as T[];
    }
    if (q.startsWith("SELECT * FROM task_triggers WHERE task_id = ?")) {
      const taskId = String(params[0]);
      return [...triggers.values()]
        .filter((t) => t.task_id === taskId)
        .map((t) => ({ ...t })) as unknown as T[];
    }
    return [] as T[];
  };

  const db: SqliteExecutor = {
    exec: async () => {},
    run: async (sql, ...params) => {
      await runCounted(sql, ...params);
    },
    runCounted,
    get: async <T extends object>(sql: string, ...params: SqliteValue[]) =>
      (await all<T>(sql, ...params))[0],
    all,
  };

  const fence = { token: 1 };
  const deps: TaskScheduleServiceDeps<{ token: number }> = {
    getDb: () => db,
    ensureReady: vi.fn(async () => {
      events.push("ensureReady");
    }),
    captureOperatingFence: vi.fn(async () => {
      events.push("captureFence");
      return fence;
    }),
    isFenceActive: vi.fn(async () => {
      events.push("isFenceActive");
      return true;
    }),
    runIfFenceActive: vi.fn(async (_fence, fn) => {
      events.push("runIfFenceActive");
      return { ok: true as const, value: await fn(db) };
    }),
    createOperatingModeError: vi.fn(() => {
      const err = new Error("系统处于恢复模式") as Error & { status: number; code: string };
      err.status = 503;
      err.code = "RECOVERY_MODE";
      return err;
    }),
    now: () => BASE_TIME,
    syncAlarm: vi.fn(async () => {
      events.push("syncAlarm");
    }),
    listArtifactRefsForRun: vi.fn(async () => []),
    morningBriefingTaskId: "sys_morning_briefing",
    eveningBriefingTaskId: "sys_evening_briefing",
    updateBriefingTime: vi.fn(async (_period, _timeStr, _now, executor) => {
      void executor;
      events.push("updateBriefingTime");
    }),
  };

  return { service: new TaskScheduleService(deps), deps, tasks, triggers, events, fence };
};

describe("TaskScheduleService", () => {
  it("returns null without calling syncAlarm when updateTask target does not exist", async () => {
    const h = createMockHarness();
    const res = await h.service.updateTask("missing", { title: "新标题" });
    expect(res).toBeNull();
    expect(h.deps.syncAlarm).not.toHaveBeenCalled();
    expect(h.events).toEqual(["ensureReady", "captureFence", "runIfFenceActive"]);
  });

  it("blocks deleting system tasks with 403 SYSTEM_TASK_PROTECTED before any delete or alarm sync", async () => {
    const h = createMockHarness();
    h.tasks.set("sys_morning_briefing", makeTaskRow({ id: "sys_morning_briefing", is_system: 1 }));
    await expect(h.service.deleteTask("sys_morning_briefing")).rejects.toMatchObject({
      status: 403,
      code: "SYSTEM_TASK_PROTECTED",
    });
    expect(h.events).toEqual(["ensureReady", "captureFence", "runIfFenceActive"]);
    expect(h.deps.syncAlarm).not.toHaveBeenCalled();
  });

  it("rejects invalid cron in createSchedule before any DB write and keeps stepwise order for valid cron", async () => {
    const h = createMockHarness();
    await expect(
      h.service.createSchedule({
        title: "坏定时",
        prompt: "p",
        triggerKind: "cron",
        cronExpr: "bad cron",
        timezone: "Asia/Shanghai",
        targetChannel: "web",
      }),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect(h.events).toEqual(["captureFence"]);

    h.events.length = 0;
    const created = await h.service.createSchedule({
      title: "早间检查",
      prompt: "检查指标",
      triggerKind: "cron",
      cronExpr: "30 8 * * *",
      timezone: "Asia/Shanghai",
      targetChannel: "web",
    });
    expect(created.nextRuns).toHaveLength(3);
    expect(h.events).toEqual([
      "captureFence",
      "runIfFenceActive",
      "insertTask",
      "runIfFenceActive",
      "insertTrigger",
      "runIfFenceActive",
      "syncSummary",
      "isFenceActive",
      "syncAlarm",
    ]);
    expect(h.deps.runIfFenceActive).toHaveBeenCalledTimes(3);
  });

  it("rejects stale fence without invoking write callback or syncAlarm", async () => {
    const h = createMockHarness();
    vi.mocked(h.deps.runIfFenceActive).mockResolvedValue({ ok: false as const });
    await expect(h.service.updateTask("rtn_1", { title: "过期代际" })).rejects.toMatchObject({
      status: 503,
      code: "RECOVERY_MODE",
    });
    await expect(h.service.deleteTask("rtn_1")).rejects.toMatchObject({
      status: 503,
      code: "RECOVERY_MODE",
    });
    expect(h.deps.syncAlarm).not.toHaveBeenCalled();
  });

  it("syncs morning/evening briefing times only for 5-part numeric cron expressions", async () => {
    const h = createMockHarness();
    h.tasks.set("sys_morning_briefing", makeTaskRow({ id: "sys_morning_briefing", is_system: 1 }));
    h.triggers.set(
      "trg_morning",
      makeTriggerRow({ id: "trg_morning", task_id: "sys_morning_briefing" }),
    );
    h.tasks.set("sys_evening_briefing", makeTaskRow({ id: "sys_evening_briefing", is_system: 1 }));
    h.triggers.set(
      "trg_evening",
      makeTriggerRow({ id: "trg_evening", task_id: "sys_evening_briefing" }),
    );

    await h.service.updateSchedule("trg_morning", { cronExpr: "5 7 * * *" });
    expect(h.deps.updateBriefingTime).toHaveBeenCalledWith(
      "morning",
      "07:05",
      BASE_TIME,
      expect.any(Object),
    );

    await h.service.updateSchedule("trg_evening", { cronExpr: "45 21 * * *" });
    expect(h.deps.updateBriefingTime).toHaveBeenCalledWith(
      "evening",
      "21:45",
      BASE_TIME,
      expect.any(Object),
    );

    vi.mocked(h.deps.updateBriefingTime).mockClear();
    await h.service.updateSchedule("trg_morning", { cronExpr: "*/15 * * * *" });
    expect(h.deps.updateBriefingTime).not.toHaveBeenCalled();
  });

  it("protects system schedules and deletes routine task only when its last trigger is removed", async () => {
    const h = createMockHarness();
    h.tasks.set("sys_morning_briefing", makeTaskRow({ id: "sys_morning_briefing", is_system: 1 }));
    h.triggers.set("trg_sys", makeTriggerRow({ id: "trg_sys", task_id: "sys_morning_briefing" }));
    expect(await h.service.removeSchedule("trg_sys")).toEqual({ ok: false, reason: "is_system" });
    expect(await h.service.removeSchedule("sys_morning_briefing")).toEqual({
      ok: false,
      reason: "is_system",
    });

    h.tasks.set("rtn_solo", makeTaskRow({ id: "rtn_solo", kind: "routine" }));
    h.triggers.set("trg_solo", makeTriggerRow({ id: "trg_solo", task_id: "rtn_solo" }));
    expect(await h.service.removeSchedule("trg_solo")).toEqual({ ok: true });
    expect(h.tasks.has("rtn_solo")).toBe(false);

    h.tasks.set("one_solo", makeTaskRow({ id: "one_solo", kind: "one_off" }));
    h.triggers.set(
      "trg_one",
      makeTriggerRow({ id: "trg_one", task_id: "one_solo", trigger_kind: "once" }),
    );
    expect(await h.service.removeSchedule("trg_one")).toEqual({ ok: true });
    expect(h.tasks.has("one_solo")).toBe(true);
  });
});
