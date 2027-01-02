import type { Harness } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import type { TaskRow } from "../../durable/repos/tasks";
import type { TaskTriggerRow } from "../../durable/repos/triggers";
import type { SqliteDatabase, SqliteExecutor } from "../../durable/sqlite";
import { TaskCoordinator, type TaskCoordinatorDeps } from "../../durable/task-coordinator";
import { cronForTime } from "../../lib/cron";
import { getTask, listTasks, markTaskRunSkipped } from "./index";

const NOW = Date.parse("2027-01-02T01:00:00.000Z");

const makeTaskRow = (overrides: Partial<TaskRow> = {}): TaskRow => ({
  id: "rtn_1",
  kind: "routine",
  title: "晨间汇总",
  prompt: "整理 100% 重点",
  status: "scheduled",
  source: "routine_schedule",
  source_channel: "web",
  origin_channel: "web",
  target_channel: "web",
  effort: "medium",
  is_system: 0,
  expected_outputs_json: "[]",
  crons_json: "[]",
  times_json: '["07:30"]',
  timezone: "Asia/Shanghai",
  schedule_status: "active",
  once: 0,
  next_run_at: NOW + 3_600_000,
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
  created_at: NOW,
  updated_at: NOW,
  ...overrides,
});

const makeTriggerRow = (overrides: Partial<TaskTriggerRow> = {}): TaskTriggerRow => ({
  id: "trg_1",
  task_id: "rtn_1",
  trigger_kind: "cron",
  cron_expr: "30 7 * * *",
  fire_at: null,
  timezone: "Asia/Shanghai",
  target_channel: "web",
  enabled: 1,
  overlap_policy: "skip",
  misfire_grace_ms: 1_800_000,
  next_fire_at: NOW + 1_800_000,
  last_fired_at: null,
  created_at: NOW,
  updated_at: NOW,
  ...overrides,
});

const makeMockDb = (handlers: {
  get?: SqliteExecutor["get"];
  all?: SqliteExecutor["all"];
  run?: SqliteExecutor["run"];
  runCounted?: SqliteExecutor["runCounted"];
  exec?: SqliteExecutor["exec"];
}): SqliteDatabase =>
  ({
    get: handlers.get ?? vi.fn(async () => undefined),
    all: handlers.all ?? vi.fn(async () => []),
    run: handlers.run ?? vi.fn(async () => undefined),
    runCounted: handlers.runCounted ?? vi.fn(async () => 0),
    exec: handlers.exec ?? vi.fn(async () => undefined),
    transaction: async <T>(fn: (tx: SqliteExecutor) => Promise<T>) =>
      fn({
        get: handlers.get ?? vi.fn(async () => undefined),
        all: handlers.all ?? vi.fn(async () => []),
        run: handlers.run ?? vi.fn(async () => undefined),
        runCounted: handlers.runCounted ?? vi.fn(async () => 0),
        exec: handlers.exec ?? vi.fn(async () => undefined),
      }),
  }) as unknown as SqliteDatabase;

describe("task domain queries & decoupling", () => {
  it("aggregates triggers in getTask and returns null when task is missing", async () => {
    const missingDb = makeMockDb({ get: vi.fn(async () => undefined) });
    expect(await getTask(missingDb, "missing")).toBeNull();

    const row = makeTaskRow();
    const trigger = makeTriggerRow();
    const db = makeMockDb({
      get: vi.fn(async () => row) as SqliteExecutor["get"],
      all: vi.fn(async () => [trigger]) as SqliteExecutor["all"],
    });

    const task = await getTask(db, row.id);
    expect(task).not.toBeNull();
    expect(task?.triggers).toHaveLength(1);
    expect(task?.triggers[0]).toMatchObject({
      id: "trg_1",
      cron_expr: "30 7 * * *",
      enabled: true,
    });
    expect(task?.schedule).toMatchObject({
      crons: ["30 7 * * *"],
      next_run_at: new Date(trigger.next_fire_at!).toISOString(),
    });
  });

  it("excludes internal anchors, escapes LIKE wildcards, and maps triggers in listTasks", async () => {
    const rows = [makeTaskRow({ id: "rtn_a" }), makeTaskRow({ id: "rtn_b", status: "waiting" })];
    const triggers = [makeTriggerRow({ id: "trg_a", task_id: "rtn_a" })];
    const all = vi.fn(async (sql: string) => {
      if (sql.includes("FROM tasks")) return rows;
      return triggers;
    }) as unknown as SqliteExecutor["all"];

    const result = await listTasks(makeMockDb({ all }), { kind: "routine", query: "100%_ok" });
    expect(result).toHaveLength(2);
    expect(result[0]?.triggers.map((t) => t.id)).toEqual(["trg_a"]);
    expect(result[1]?.triggers).toEqual([]);

    const [taskSql, ...params] = (all as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(taskSql).toContain("id NOT IN");
    expect(taskSql).toContain("ESCAPE '\\'");
    expect(params).toContain("main");
    expect(params).toContain("%100\\%\\_ok%");
  });

  it("cancels active runs through injected approval and browser-handoff ports", async () => {
    const abort = vi.fn(async () => undefined);
    const harness = {
      conversation: vi.fn(async () => ({ abort })),
    } as unknown as Harness;

    const db = makeMockDb({
      all: vi.fn(async () => [
        { id: "run_1", conversation_id: 42, task_id: "task_1", status: "cancelled" },
      ]) as unknown as SqliteExecutor["all"],
      get: vi.fn(async () =>
        makeTaskRow({ id: "task_1", kind: "one_off", status: "cancelled" }),
      ) as unknown as SqliteExecutor["get"],
    });

    const listPendingApprovalsForSession = vi.fn(async () => [{ id: "apr_1" }]);
    const rejectApproval = vi.fn(async () => undefined);
    const listWaitingBrowserHandoffsForSession = vi.fn(async () => [{ id: "bh_1" }]);
    const settleBrowserHandoff = vi.fn(async () => undefined);
    const syncTaskParts = vi.fn(async () => undefined);

    const coordinator = new TaskCoordinator({
      db,
      harness,
      now: () => NOW,
      timezone: "Asia/Shanghai",
      ensureChannelRoot: vi.fn(),
      resolveRootConfig: vi.fn(),
      syncAlarm: vi.fn(),
      syncAlarmAfterRun: vi.fn(),
      drainTasks: vi.fn(),
      listPendingApprovalsForSession,
      rejectApproval,
      listWaitingBrowserHandoffsForSession,
      settleBrowserHandoff,
      syncTaskParts,
    } satisfies TaskCoordinatorDeps);

    const res = await coordinator.cancel("task_1");
    expect(res).toEqual({ cancelledRuns: 1, status: "cancelled" });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(listPendingApprovalsForSession).toHaveBeenCalledWith("task_1");
    expect(rejectApproval).toHaveBeenCalledWith("apr_1", NOW);
    expect(listWaitingBrowserHandoffsForSession).toHaveBeenCalledWith("task_1");
    expect(settleBrowserHandoff).toHaveBeenCalledWith("bh_1", "cancelled", NOW);
    expect(syncTaskParts).toHaveBeenCalledWith("task_1");
  });

  it("preserves existing task status when cancel finds no active runs", async () => {
    const listPendingApprovalsForSession = vi.fn(async () => [{ id: "apr_1" }]);
    const listWaitingBrowserHandoffsForSession = vi.fn(async () => [{ id: "bh_1" }]);
    const settleBrowserHandoff = vi.fn(async () => undefined);
    const syncTaskParts = vi.fn(async () => undefined);

    const coordinator = new TaskCoordinator({
      db: makeMockDb({
        all: vi.fn(async () => []) as unknown as SqliteExecutor["all"],
        get: vi.fn(async () =>
          makeTaskRow({ id: "task_done", status: "done" }),
        ) as unknown as SqliteExecutor["get"],
      }),
      harness: { conversation: vi.fn() } as unknown as Harness,
      now: () => NOW,
      timezone: "Asia/Shanghai",
      ensureChannelRoot: vi.fn(),
      resolveRootConfig: vi.fn(),
      syncAlarm: vi.fn(),
      syncAlarmAfterRun: vi.fn(),
      drainTasks: vi.fn(),
      listPendingApprovalsForSession,
      rejectApproval: vi.fn(),
      listWaitingBrowserHandoffsForSession,
      settleBrowserHandoff,
      syncTaskParts,
    });

    const res = await coordinator.cancel("task_done");
    expect(res).toEqual({ cancelledRuns: 0, status: "done" });
    expect(listPendingApprovalsForSession).not.toHaveBeenCalled();
    expect(listWaitingBrowserHandoffsForSession).not.toHaveBeenCalled();
    expect(settleBrowserHandoff).not.toHaveBeenCalled();
    expect(syncTaskParts).not.toHaveBeenCalled();
  });

  it("marks only queued runs skipped and keeps previous non-skipped snapshot", async () => {
    const run = vi.fn<SqliteExecutor["run"]>(async () => undefined);
    await markTaskRunSkipped(makeMockDb({ run }), "run_queued", "trigger_disabled", NOW);
    expect(run).toHaveBeenCalledTimes(2);
    expect(String(run.mock.calls[0]?.[0])).toContain("WHERE id = ? AND status = 'queued'");
    expect(run.mock.calls[0]?.slice(1)).toEqual(["trigger_disabled", NOW, NOW, "run_queued"]);
    expect(String(run.mock.calls[1]?.[0])).toContain("r.status <> 'skipped'");
  });

  it("converts HH:mm strings and falls back for invalid times in cronForTime", () => {
    expect(cronForTime("07:30")).toBe("30 7 * * *");
    expect(cronForTime(" 21:05 ")).toBe("5 21 * * *");
    expect(cronForTime("25:99", 8, 15)).toBe("15 8 * * *");
  });
});
