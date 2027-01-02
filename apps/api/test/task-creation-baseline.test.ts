import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { taskSchema } from "@shiguang/shared";
import { getHub } from "../src/durable/user-hub";
import { getTaskRow } from "../src/durable/repos/tasks";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;

const login = async () => {
  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  return `${SESSION_COOKIE}=${token}`;
};

const api = (cookie: string, path: string, init: RequestInit = {}) =>
  app.request(
    path,
    {
      ...init,
      headers: {
        cookie,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    },
    bindings,
  );

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("#96 task creation & enqueue baseline characterization", () => {
  it("creates routine with crons + fire_at without once in a single tx, deriving next_run_at from enabled cron triggers", async () => {
    const cookie = await login();
    const farFutureFireAt = "2035-06-01T12:00:00.000Z";
    const res = await api(cookie, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        kind: "routine",
        title: "每日摘要",
        prompt: "总结今天的记录",
        crons: ["0 9 * * *"],
        fire_at: farFutureFireAt,
        timezone: "Asia/Shanghai",
      }),
    });
    expect(res.status).toBe(201);
    const task = taskSchema.parse(await res.json());
    expect(task.kind).toBe("routine");
    expect(task.status).toBe("scheduled");
    expect(task.schedule?.once).toBe(false);
    // triggers.ts:378-399：未设 once 时以启用触发器最早 next_fire_at 回写，而非原始 fire_at。
    expect(task.schedule?.next_run_at).toBeTruthy();
    expect(task.schedule?.next_run_at).not.toBe(farFutureFireAt);

    await runInDurableObject(getHub(bindings), async (_instance, state) => {
      const sql = state.storage.sql;
      const runCount = Number(
        sql.exec("SELECT COUNT(*) AS c FROM task_runs WHERE task_id = ?", task.id).one().c,
      );
      expect(runCount).toBe(0);
      const triggers = [
        ...sql.exec(
          "SELECT trigger_kind, cron_expr, fire_at FROM task_triggers WHERE task_id = ?",
          task.id,
        ),
      ];
      expect(triggers).toHaveLength(1);
      expect(triggers[0]?.trigger_kind).toBe("cron");
      expect(triggers[0]?.fire_at).toBeNull();
    });
  });

  it("rejects invalid cron at HTTP layer with 400 before touching hub", async () => {
    const cookie = await login();
    const res = await api(cookie, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        kind: "routine",
        title: "坏表达式",
        prompt: "x",
        crons: ["not a cron"],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("cron 表达式无效");
  });

  it("preserves current client_event_id replay semantics: creates 2nd task row, reuses 1st run, deduplicates initial card", async () => {
    const cookie = await login();
    const payload = {
      kind: "one_off",
      title: "幂等重放测试",
      prompt: "整理笔记",
      client_event_id: "evt_replay_fixed_1",
    };

    const firstRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    expect(firstRes.status).toBe(201);
    const firstTask = taskSchema.parse(await firstRes.json());

    const secondRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    expect(secondRes.status).toBe(201);
    const secondTask = taskSchema.parse(await secondRes.json());

    expect(secondTask.id).not.toBe(firstTask.id);

    await runInDurableObject(getHub(bindings), async (_instance, state) => {
      const sql = state.storage.sql;
      const tasks = [
        ...sql.exec("SELECT id FROM tasks WHERE title = '幂等重放测试' ORDER BY created_at ASC"),
      ];
      expect(tasks).toHaveLength(2);
      const runs = [
        ...sql.exec(
          "SELECT id, task_id FROM task_runs WHERE dedupe_key = ?",
          "task:evt_replay_fixed_1",
        ),
      ];
      expect(runs).toHaveLength(1);
      expect(runs[0]?.task_id).toBe(firstTask.id);
      const initCards = [
        ...sql.exec("SELECT id FROM outbox WHERE run_answer_id = ?", `task-init:${runs[0]?.id}`),
      ];
      expect(initCards).toHaveLength(1);
    });
  });

  it("preserves runTaskNow 404, 503 RECOVERY_MODE on freeze, and routine card suppression", async () => {
    const cookie = await login();
    const missingRes = await api(cookie, "/api/tasks/nonexistent_task/run", { method: "POST" });
    expect(missingRes.status).toBe(404);

    const routineRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        kind: "routine",
        title: "手动触发例行",
        prompt: "检查状态",
        crons: ["0 9 * * *"],
      }),
    });
    expect(routineRes.status).toBe(201);
    const routine = taskSchema.parse(await routineRes.json());

    const runRes = await api(cookie, `/api/tasks/${routine.id}/run`, { method: "POST" });
    expect(runRes.status).toBe(202);
    const { run } = (await runRes.json()) as { run: { id: string; trigger_source: string } };
    expect(run.trigger_source).toBe("manual_run");

    await runInDurableObject(getHub(bindings), async (_instance, state) => {
      const initCards = [
        ...state.storage.sql.exec(
          "SELECT id FROM outbox WHERE run_answer_id = ?",
          `task-init:${run.id}`,
        ),
      ];
      expect(initCards).toHaveLength(0);
    });

    // 通过持久化冻结状态直接触发 RECOVERY_MODE，不依赖测试后门方法。
    await runInDurableObject(getHub(bindings), async (instance) => {
      (instance as unknown as { operatingFrozen: boolean }).operatingFrozen = true;
    });
    const frozenRunRes = await api(cookie, `/api/tasks/${routine.id}/run`, { method: "POST" });
    expect(frozenRunRes.status).toBe(503);
    expect(await frozenRunRes.text()).toContain("RECOVERY_MODE");
  });

  it("preserves one_off two-tx freeze gap: returns 503 RECOVERY_MODE leaving orphan queued task without run", async () => {
    const cookie = await login();
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as {
        runIfFenceActive: (
          fence: unknown,
          fn: (tx: unknown) => Promise<unknown>,
        ) => Promise<{ ok: true; value: unknown } | { ok: false }>;
        operatingFrozen: boolean;
      };
      const orig = hub.runIfFenceActive.bind(instance);
      let calls = 0;
      const spy = vi.spyOn(hub, "runIfFenceActive").mockImplementation(async (fence, fn) => {
        calls += 1;
        if (calls === 1) {
          return orig(fence, fn);
        }
        // 模拟两事务之间进入冻结：第二次 runIfFenceActive 返回 { ok: false }。
        hub.operatingFrozen = true;
        return { ok: false };
      });
      try {
        await expect(
          instance.createTask({
            kind: "one_off",
            title: "孤儿任务现场",
            prompt: "两事务间冻结",
          }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
      } finally {
        spy.mockRestore();
        hub.operatingFrozen = false;
      }
      const sql = state.storage.sql;
      const orphan = [...sql.exec("SELECT id, status FROM tasks WHERE title = '孤儿任务现场'")];
      expect(orphan).toHaveLength(1);
      expect(orphan[0]?.status).toBe("queued");
      const runs = [
        ...sql.exec("SELECT id FROM task_runs WHERE task_id = ?", String(orphan[0]?.id)),
      ];
      expect(runs).toHaveLength(0);
    });
    // 确认未意外影响 HTTP 层会话。
    expect(cookie).toContain(SESSION_COOKIE);
  });

  it("preserves agent startTask direct row insert before fence capture and skips initial status card", async () => {
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as {
        createHost: () => {
          startTask: (input: {
            title: string;
            prompt: string;
            originChannel: "web";
            turnId: string | null;
            originMessageId: string | null;
          }) => Promise<{ task: { id: string; source: string }; runId: string; status: string }>;
        };
        db: Parameters<typeof getTaskRow>[0];
      };
      const host = hub.createHost();
      const created = await host.startTask({
        title: "子任务",
        prompt: "帮我检查日志",
        originChannel: "web",
        turnId: "turn_agent_1",
        originMessageId: null,
      });
      expect(created.task.source).toBe("agent_delegation");
      expect(await getTaskRow(hub.db, created.task.id)).toBeTruthy();

      const initCards = [
        ...state.storage.sql.exec(
          "SELECT id FROM outbox WHERE run_answer_id = ?",
          `task-init:${created.runId}`,
        ),
      ];
      expect(initCards).toHaveLength(0);

      // 冻结期间调用 startTask：保留现状（先直接建行，随后 enqueue 捕获 fence 抛 503 RECOVERY_MODE）。
      const frozenHub = instance as unknown as { operatingFrozen: boolean };
      frozenHub.operatingFrozen = true;
      try {
        await expect(
          host.startTask({
            title: "冻结期间子任务",
            prompt: "应留下无 run 队列任务",
            originChannel: "web",
            turnId: "turn_agent_frozen",
            originMessageId: null,
          }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
      } finally {
        frozenHub.operatingFrozen = false;
      }
      const frozenTask = [
        ...state.storage.sql.exec("SELECT id, status FROM tasks WHERE title = '冻结期间子任务'"),
      ];
      expect(frozenTask).toHaveLength(1);
      expect(frozenTask[0]?.status).toBe("queued");
      const frozenRuns = [
        ...state.storage.sql.exec(
          "SELECT id FROM task_runs WHERE task_id = ?",
          String(frozenTask[0]?.id),
        ),
      ];
      expect(frozenRuns).toHaveLength(0);
    });
  });
});
