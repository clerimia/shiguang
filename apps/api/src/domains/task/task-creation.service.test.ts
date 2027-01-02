import { describe, expect, it, vi } from "vitest";
import type { SqliteExecutor, SqliteValue } from "../../durable/sqlite";
import { TaskCreationService, type TaskCreationServiceDeps } from "./task-creation.service";
import type { TaskRow } from "../../durable/repos/tasks";
import type { TaskRunRow } from "./task-runs.repo";

interface MockDbState {
  tasks: Map<string, TaskRow>;
  runs: Map<string, TaskRunRow>;
  triggers: Array<Record<string, unknown>>;
}

const makeTaskRow = (overrides: Partial<TaskRow> = {}): TaskRow => ({
  id: "tsk_existing",
  kind: "one_off",
  title: "已有任务",
  prompt: "检查服务健康状态",
  status: "queued",
  source: "user_request",
  source_channel: "web",
  origin_channel: "web",
  target_channel: "web",
  effort: "medium",
  is_system: 0,
  expected_outputs_json: "[]",
  crons_json: "[]",
  times_json: "[]",
  timezone: "Asia/Shanghai",
  schedule_status: null,
  once: 0,
  next_run_at: null,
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
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
  ...overrides,
});

const createInMemorySqlite = (state: MockDbState) => {
  const execCalls: string[] = [];

  const runCounted = async (sql: string, ...params: SqliteValue[]): Promise<number> => {
    execCalls.push(sql);
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("INSERT INTO tasks")) {
      const id = String(params[0]);
      const row = makeTaskRow({
        id,
        kind: params[1] as TaskRow["kind"],
        title: String(params[2]),
        prompt: String(params[3]),
        status: params[4] as TaskRow["status"],
        source: params[5] as TaskRow["source"],
        source_channel: params[6] as TaskRow["source_channel"],
        origin_channel: params[7] as TaskRow["origin_channel"],
        target_channel: params[8] as TaskRow["target_channel"],
        effort: params[9] as TaskRow["effort"],
        is_system: Number(params[10]),
        expected_outputs_json: String(params[11]),
        crons_json: String(params[12]),
        times_json: String(params[13]),
        timezone: String(params[14]),
        schedule_status: (params[15] as TaskRow["schedule_status"]) ?? null,
        once: Number(params[16]),
        next_run_at: params[17] === null ? null : Number(params[17]),
        turn_id: params[18] === null ? null : String(params[18]),
        origin_message_id: params[19] === null ? null : String(params[19]),
        source_moment_ids_json: String(params[20]),
        source_artifact_refs_json: String(params[21]),
        authorized_machine_id: params[22] === null ? null : String(params[22]),
        authorized_machine_role: null,
        memory_import_path: params[24] === null ? null : String(params[24]),
        memory_import_attachment_refs_json: String(params[25]),
        created_at: Number(params[26]),
        updated_at: Number(params[27]),
      });
      state.tasks.set(id, row);
      return 1;
    }

    if (normalized.startsWith("INSERT INTO task_triggers")) {
      state.triggers.push({
        id: String(params[0]),
        task_id: String(params[1]),
        trigger_kind: String(params[2]),
        cron_expr: params[3],
        fire_at: params[4],
        timezone: String(params[5]),
        target_channel: String(params[6]),
        enabled: Number(params[7]),
        overlap_policy: String(params[8]),
        misfire_grace_ms: Number(params[9]),
        next_fire_at: params[10],
        last_fired_at: null,
        created_at: Number(params[11]),
        updated_at: Number(params[12]),
      });
      return 1;
    }

    if (normalized.startsWith("UPDATE tasks SET crons_json =")) {
      const taskId = String(params[6]);
      const existing = state.tasks.get(taskId);
      if (existing) {
        existing.crons_json = String(params[0]);
        existing.timezone = String(params[1]);
        existing.once = Number(params[2]);
        existing.schedule_status = params[3] as TaskRow["schedule_status"];
        existing.next_run_at = params[4] === null ? null : Number(params[4]);
        existing.updated_at = Math.max(existing.updated_at, Number(params[5]));
      }
      return existing ? 1 : 0;
    }

    if (normalized.startsWith("INSERT OR IGNORE INTO task_runs")) {
      const id = String(params[0]);
      const dedupeKey = params[3] === null ? null : String(params[3]);
      const existing =
        dedupeKey !== null
          ? [...state.runs.values()].find((r) => r.dedupe_key === dedupeKey)
          : undefined;
      if (existing) return 0;
      const runRow: TaskRunRow = {
        id,
        task_id: String(params[1]),
        trigger_id: params[2] === null ? null : String(params[2]),
        dedupe_key: dedupeKey,
        session_kind: params[4] as TaskRunRow["session_kind"],
        conversation_id: null,
        status: params[5] as TaskRunRow["status"],
        trigger_type: params[6] as TaskRunRow["trigger_type"],
        trigger_source: String(params[7]),
        source_channel: params[8] as TaskRunRow["source_channel"],
        target_channel: params[9] as TaskRunRow["target_channel"],
        authorized_machine_id: params[10] === null ? null : String(params[10]),
        authorized_machine_role: (params[11] as TaskRunRow["authorized_machine_role"]) ?? null,
        memory_import_path: params[12] === null ? null : String(params[12]),
        memory_import_attachment_refs_json: String(params[13]),
        prior_artifact_refs_json: String(params[14]),
        artifact_refs_json: "[]",
        published_artifact_refs_json: "[]",
        planned_at: params[15] === null ? null : Number(params[15]),
        skip_reason: params[16] === null ? null : String(params[16]),
        notified: 0,
        callback_delivered: 0,
        turn_id: params[17] === null ? null : String(params[17]),
        origin_message_id: params[18] === null ? null : String(params[18]),
        conclusion_json: null,
        started_at: Number(params[19]),
        completed_at: params[20] === null ? null : Number(params[20]),
        seen_at: null,
        updated_at: Number(params[21]),
      };
      state.runs.set(id, runRow);
      return 1;
    }

    if (normalized.startsWith("UPDATE tasks SET latest_run_id")) {
      const taskId = String(params[2]);
      const existing = state.tasks.get(taskId);
      if (existing) {
        existing.latest_run_id = String(params[0]);
        existing.status = "queued";
        existing.latest_conclusion_json = null;
        existing.completed_at = null;
        existing.seen_at = null;
        existing.updated_at = Number(params[1]);
      }
      return existing ? 1 : 0;
    }

    return 0;
  };

  const run = async (sql: string, ...params: SqliteValue[]): Promise<void> => {
    await runCounted(sql, ...params);
  };

  const all = async <T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized.startsWith("SELECT * FROM tasks WHERE id = ?")) {
      const row = state.tasks.get(String(params[0]));
      return (row ? [{ ...row }] : []) as unknown as T[];
    }
    if (normalized.startsWith("SELECT * FROM task_triggers WHERE id = ?")) {
      const row = state.triggers.find((t) => t.id === String(params[0]));
      return (row ? [{ ...row }] : []) as unknown as T[];
    }
    if (normalized.startsWith("SELECT * FROM task_triggers WHERE task_id = ?")) {
      const taskId = String(params[0]);
      return state.triggers
        .filter((t) => t.task_id === taskId)
        .map((t) => ({ ...t })) as unknown as T[];
    }
    if (normalized.startsWith("SELECT * FROM task_runs WHERE id = ?")) {
      const row = state.runs.get(String(params[0]));
      return (row ? [{ ...row }] : []) as unknown as T[];
    }
    if (normalized.startsWith("SELECT * FROM task_runs WHERE dedupe_key = ?")) {
      const key = String(params[0]);
      const row = [...state.runs.values()].find((r) => r.dedupe_key === key);
      return (row ? [{ ...row }] : []) as unknown as T[];
    }
    if (normalized.startsWith("SELECT source,")) {
      const row = state.tasks.get(String(params[0]));
      return (row ? [{ ...row }] : []) as unknown as T[];
    }
    return [] as T[];
  };

  const get = async <T extends object>(
    sql: string,
    ...params: SqliteValue[]
  ): Promise<T | undefined> => {
    const rows = await all<T>(sql, ...params);
    return rows[0];
  };

  const exec = async (sql: string): Promise<void> => {
    execCalls.push(sql);
  };

  const executor: SqliteExecutor = { exec, run, runCounted, get, all };
  return { executor, execCalls };
};

const createHarness = (overrides: Partial<TaskCreationServiceDeps<{ token: number }>> = {}) => {
  const state: MockDbState = {
    tasks: new Map(),
    runs: new Map(),
    triggers: [],
  };
  const { executor, execCalls } = createInMemorySqlite(state);
  const events: string[] = [];
  const fence = { token: 1 };

  const deps: TaskCreationServiceDeps<{ token: number }> = {
    getDb: () => executor,
    ensureReady: vi.fn(async () => {
      events.push("ensureReady");
    }),
    assertOperating: vi.fn(() => {
      events.push("assertOperating");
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
      return { ok: true as const, value: await fn(executor) };
    }),
    createOperatingModeError: vi.fn(() => {
      const err = new Error("系统处于恢复模式") as Error & { status: number; code: string };
      err.status = 503;
      err.code = "RECOVERY_MODE";
      return err;
    }),
    now: () => 1_700_000_000_000,
    getTimezone: () => "Asia/Shanghai",
    postInitialCard: vi.fn(async () => {
      events.push("postInitialCard");
    }),
    drainTasks: vi.fn(async () => {
      events.push("drainTasks");
    }),
    syncTaskParts: vi.fn(async () => {
      events.push("syncTaskParts");
    }),
    syncAlarm: vi.fn(async () => {
      events.push("syncAlarm");
    }),
    ...overrides,
  };

  return { service: new TaskCreationService(deps), deps, state, events, fence, execCalls };
};

describe("TaskCreationService", () => {
  it("runs routine creation in a single protected tx and handles crons + fire_at without once", async () => {
    const h = createHarness();
    const farFuture = "2035-06-01T12:00:00.000Z";
    const task = await h.service.createTask({
      kind: "routine",
      title: "每日摘要",
      prompt: "总结",
      crons: ["0 9 * * *"],
      fire_at: farFuture,
    });

    expect(task.kind).toBe("routine");
    expect(task.schedule?.once).toBe(false);
    expect(task.schedule?.next_run_at).toBeTruthy();
    expect(task.schedule?.next_run_at).not.toBe(farFuture);
    expect(h.state.triggers).toHaveLength(1);
    expect(h.state.triggers[0]?.trigger_kind).toBe("cron");
    expect(h.state.triggers[0]?.fire_at).toBeNull();
    expect(h.deps.runIfFenceActive).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([
      "ensureReady",
      "captureFence",
      "runIfFenceActive",
      "isFenceActive",
      "syncAlarm",
    ]);
  });

  it("creates once trigger for fire_at without crons and skips syncAlarm if fence drops", async () => {
    const h = createHarness({
      isFenceActive: vi.fn(async () => false),
    });
    const task = await h.service.createTask({
      kind: "routine",
      title: "单次提醒",
      prompt: "提醒我喝水",
      fire_at: "2035-01-01T08:00:00.000Z",
    });

    expect(task.schedule?.once).toBe(true);
    expect(h.state.triggers).toHaveLength(1);
    expect(h.state.triggers[0]?.trigger_kind).toBe("once");
    expect(h.deps.syncAlarm).not.toHaveBeenCalled();
  });

  it("reuses one captured fence across two tx for one_off and runs 3 fence gates in order", async () => {
    const h = createHarness();
    const task = await h.service.createTask({
      kind: "one_off",
      title: "整理会议纪要",
      prompt: "提炼行动项并输出摘要",
      client_event_id: "evt_1",
    });

    expect(h.deps.captureOperatingFence).toHaveBeenCalledTimes(1);
    expect(h.deps.runIfFenceActive).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.deps.runIfFenceActive).mock.calls[0]?.[0]).toBe(h.fence);
    expect(vi.mocked(h.deps.runIfFenceActive).mock.calls[1]?.[0]).toBe(h.fence);
    expect(h.events).toEqual([
      "ensureReady",
      "captureFence",
      "runIfFenceActive",
      "runIfFenceActive",
      "isFenceActive",
      "postInitialCard",
      "isFenceActive",
      "drainTasks",
      "isFenceActive",
      "syncTaskParts",
      "syncAlarm",
    ]);
    const run = [...h.state.runs.values()][0]!;
    expect(run.dedupe_key).toBe("task:evt_1");
    expect(h.deps.postInitialCard).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "chat:web",
        sourceChannel: "web",
        runAnswerId: `task-init:${run.id}`,
        fence: h.fence,
        parts: [
          expect.objectContaining({
            type: "task_status",
            task_id: task.id,
            run_id: run.id,
            status: "queued",
            summary: "手动创建 · 提炼行动项并输出摘要",
          }),
        ],
      }),
    );
  });

  it("suppresses postInitialCard / drainTasks / syncTaskParts+syncAlarm independently when each gate fails", async () => {
    // Gate 1 fails
    const g1 = createHarness({
      isFenceActive: vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true),
    });
    await g1.service.createTask({ kind: "one_off", title: "G1", prompt: "p" });
    expect(g1.deps.postInitialCard).not.toHaveBeenCalled();
    expect(g1.deps.drainTasks).toHaveBeenCalledTimes(1);
    expect(g1.deps.syncTaskParts).toHaveBeenCalledTimes(1);
    expect(g1.deps.syncAlarm).toHaveBeenCalledTimes(1);

    // Gate 2 fails
    const g2 = createHarness({
      isFenceActive: vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true),
    });
    await g2.service.createTask({ kind: "one_off", title: "G2", prompt: "p" });
    expect(g2.deps.postInitialCard).toHaveBeenCalledTimes(1);
    expect(g2.deps.drainTasks).not.toHaveBeenCalled();
    expect(g2.deps.syncTaskParts).toHaveBeenCalledTimes(1);
    expect(g2.deps.syncAlarm).toHaveBeenCalledTimes(1);

    // Gate 3 fails
    const g3 = createHarness({
      isFenceActive: vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
    });
    await g3.service.createTask({ kind: "one_off", title: "G3", prompt: "p" });
    expect(g3.deps.postInitialCard).toHaveBeenCalledTimes(1);
    expect(g3.deps.drainTasks).toHaveBeenCalledTimes(1);
    expect(g3.deps.syncTaskParts).not.toHaveBeenCalled();
    expect(g3.deps.syncAlarm).not.toHaveBeenCalled();
  });

  it("throws fresh operating mode error when tx B rejects in one_off creation, leaving orphan row", async () => {
    let calls = 0;
    const h = createHarness();
    const orig = vi.mocked(h.deps.runIfFenceActive).getMockImplementation()!;
    vi.mocked(h.deps.runIfFenceActive).mockImplementation(async (fence, fn) => {
      calls += 1;
      if (calls === 1) return orig(fence, fn);
      return { ok: false as const };
    });

    await expect(
      h.service.createTask({ kind: "one_off", title: "孤儿", prompt: "x" }),
    ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
    expect(h.state.tasks.size).toBe(1);
    expect(h.state.runs.size).toBe(0);
    expect(h.deps.createOperatingModeError).toHaveBeenCalledTimes(1);
  });

  it("checks assertOperating and 404 before fence capture in runTaskNow and suppresses routine card", async () => {
    const h = createHarness();
    await expect(h.service.runTaskNow("missing")).rejects.toMatchObject({ status: 404 });
    expect(h.events).toEqual(["ensureReady", "assertOperating"]);
    expect(h.deps.captureOperatingFence).not.toHaveBeenCalled();

    const routineRow = makeTaskRow({ id: "rtn_1", kind: "routine", source: "routine_schedule" });
    h.state.tasks.set(routineRow.id, routineRow);
    const run = await h.service.runTaskNow("rtn_1");
    expect(run.trigger_type).toBe("routine_schedule");
    expect(run.trigger_source).toBe("manual_run");
    expect(h.deps.postInitialCard).not.toHaveBeenCalled();
  });

  it("inserts task row directly before fence capture in startTask and skips initial status card", async () => {
    const h = createHarness({
      captureOperatingFence: vi.fn(async () => {
        h.events.push("captureFence");
        expect(h.state.tasks.size).toBe(1);
        const err = new Error("恢复模式") as Error & { status: number; code: string };
        err.status = 503;
        err.code = "RECOVERY_MODE";
        throw err;
      }),
    });

    await expect(
      h.service.startTask({
        title: "子任务",
        prompt: "排查异常",
        originChannel: "web",
        turnId: "turn_1",
        originMessageId: null,
      }),
    ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
    expect(h.state.tasks.size).toBe(1);
    expect([...h.state.tasks.values()][0]?.source).toBe("agent_delegation");
    expect(h.state.runs.size).toBe(0);
    expect(h.deps.postInitialCard).not.toHaveBeenCalled();
  });
});
