import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { taskSchema } from "@shiguang/shared";
import { getBotProfile } from "../src/durable/repos/settings";
import { getTaskRow } from "../src/durable/repos/tasks";
import { listTriggersForTask } from "../src/durable/repos/triggers";
import { getHub } from "../src/durable/user-hub";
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

interface HostScheduleTools {
  listSchedules: (filter: {
    enabled?: boolean;
    kind?: "once" | "cron";
    limit?: number;
  }) => Promise<Array<{ id: string; task_id: string; is_system: boolean }>>;
  getScheduleDetail: (
    scheduleId: string,
  ) => Promise<{ trigger: { id: string }; task: { id: string }; recent_runs: unknown[] } | null>;
  createSchedule: (input: {
    title: string;
    prompt: string;
    triggerKind: "once" | "cron";
    cronExpr?: string;
    fireAt?: number;
    timezone: string;
    targetChannel: "web";
  }) => Promise<{ trigger: { id: string }; task: { id: string }; nextRuns: string[] }>;
  updateSchedule: (
    scheduleId: string,
    patch: { cronExpr?: string | null; title?: string; enabled?: boolean },
  ) => Promise<{ trigger: { id: string; cron_expr: string | null }; task: { id: string } } | null>;
  removeSchedule: (
    scheduleId: string,
  ) => Promise<{ ok: boolean; reason?: "not_found" | "is_system" }>;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("#96 TaskScheduleService real DO regression", () => {
  it("supports in-place single trigger update, multi-trigger rebuild, artifact dedup, and preserves authorized_machine_id", async () => {
    const cookie = await login();
    const createRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        kind: "routine",
        title: "初始标题",
        prompt: "初始指令",
        crons: ["0 9 * * *"],
        authorized_machine_id: "mac_auth_1",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = taskSchema.parse(await createRes.json());
    const initialTriggerId = created.triggers[0]!.id;

    // Single trigger in-place update keeps trigger ID and authorized_machine_id.
    const singlePatch = await api(cookie, `/api/tasks/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        title: "原地更新",
        crons: ["30 10 * * *"],
        source_artifact_refs: [
          { artifact_id: "art_1", version: 1 },
          { artifact_id: "art_2", version: 1 },
        ],
      }),
    });
    expect(singlePatch.status).toBe(200);
    const updatedSingle = taskSchema.parse(await singlePatch.json());
    expect(updatedSingle.title).toBe("原地更新");
    expect(updatedSingle.triggers).toHaveLength(1);
    expect(updatedSingle.triggers[0]!.id).toBe(initialTriggerId);
    expect(updatedSingle.triggers[0]!.cron_expr).toBe("30 10 * * *");
    expect(updatedSingle.authorized_machine_id).toBe("mac_auth_1");
    expect(updatedSingle.source_artifact_refs).toEqual([
      { artifact_id: "art_1", version: 1 },
      { artifact_id: "art_2", version: 1 },
    ]);

    // Direct RPC preserves service-level deduplication for duplicate source_artifact_refs.
    await runInDurableObject(getHub(bindings), async (instance) => {
      const deduped = await instance.updateTask(created.id, {
        source_artifact_refs: [
          { artifact_id: "art_1", version: 1 },
          { artifact_id: "art_1", version: 1 },
          { artifact_id: "art_2", version: 1 },
        ],
      });
      expect(deduped?.source_artifact_refs).toEqual([
        { artifact_id: "art_1", version: 1 },
        { artifact_id: "art_2", version: 1 },
      ]);
    });

    // Multi-trigger rebuild replaces old trigger with two new triggers.
    const multiPatch = await api(cookie, `/api/tasks/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ crons: ["0 8 * * *", "0 20 * * *"] }),
    });
    expect(multiPatch.status).toBe(200);
    const updatedMulti = taskSchema.parse(await multiPatch.json());
    expect(updatedMulti.triggers).toHaveLength(2);
    expect(updatedMulti.triggers.map((t) => t.cron_expr).sort()).toEqual([
      "0 20 * * *",
      "0 8 * * *",
    ]);
    expect(updatedMulti.triggers.some((t) => t.id === initialTriggerId)).toBe(false);
    expect(updatedMulti.authorized_machine_id).toBe("mac_auth_1");
  });

  it("rolls back task update and old triggers atomically when trigger rebuild fails, without calling syncAlarm", async () => {
    const cookie = await login();
    const createRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        kind: "routine",
        title: "回滚前标题",
        prompt: "回滚测试",
        crons: ["0 9 * * *"],
        authorized_machine_id: "mac_keep",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = taskSchema.parse(await createRes.json());
    const oldTriggerId = created.triggers[0]!.id;

    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as {
        ready: Promise<void>;
        db: Parameters<typeof getTaskRow>[0];
        syncAlarm: () => Promise<void>;
      };
      await hub.ready;
      const alarmSpy = vi.spyOn(hub, "syncAlarm");
      state.storage.sql.exec(
        `CREATE TRIGGER fail_trigger_rebuild BEFORE INSERT ON task_triggers
         BEGIN SELECT RAISE(ABORT, 'injected_trigger_failure'); END`,
      );
      try {
        await expect(
          instance.updateTask(created.id, {
            title: "不应提交的标题",
            crons: ["0 7 * * *", "0 19 * * *"],
            authorized_machine_id: "mac_new",
          }),
        ).rejects.toThrow("injected_trigger_failure");
        expect(alarmSpy).not.toHaveBeenCalled();

        const row = await getTaskRow(hub.db, created.id);
        expect(row?.title).toBe("回滚前标题");
        expect(row?.authorized_machine_id).toBe("mac_keep");
        const triggers = await listTriggersForTask(hub.db, created.id);
        expect(triggers).toHaveLength(1);
        expect(triggers[0]?.id).toBe(oldTriggerId);
        expect(triggers[0]?.cron_expr).toBe("0 9 * * *");
      } finally {
        alarmSpy.mockRestore();
        state.storage.sql.exec("DROP TRIGGER IF EXISTS fail_trigger_rebuild");
      }
    });
  });

  it("enforces system task delete protection (403) and RECOVERY_MODE freeze (503) on HTTP updateTask/deleteTask", async () => {
    const cookie = await login();
    const sysDel = await api(cookie, "/api/tasks/sys_morning_briefing", { method: "DELETE" });
    expect(sysDel.status).toBe(403);
    expect(await sysDel.text()).toContain("SYSTEM_TASK_PROTECTED");

    await runInDurableObject(getHub(bindings), async (instance) => {
      (instance as unknown as { operatingFrozen: boolean }).operatingFrozen = true;
    });
    const frozenPatch = await api(cookie, "/api/tasks/sys_morning_briefing", {
      method: "PATCH",
      body: JSON.stringify({ title: "冻结期间修改" }),
    });
    expect(frozenPatch.status).toBe(503);
    expect(await frozenPatch.text()).toContain("RECOVERY_MODE");

    const frozenDel = await api(cookie, "/api/tasks/sys_morning_briefing", { method: "DELETE" });
    expect(frozenDel.status).toBe(503);
    expect(await frozenDel.text()).toContain("RECOVERY_MODE");
  });

  it("preserves Host 5-tool suite behavior: ID fallback, briefing time sync, system protection, and last-trigger removal", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as {
        ready: Promise<void>;
        db: Parameters<typeof getTaskRow>[0];
        createHost: () => HostScheduleTools;
      };
      await hub.ready;
      const host = hub.createHost();

      const created = await host.createSchedule({
        title: "周报提醒",
        prompt: "生成本周摘要",
        triggerKind: "cron",
        cronExpr: "0 18 * * 5",
        timezone: "Asia/Shanghai",
        targetChannel: "web",
      });
      expect(created.nextRuns).toHaveLength(3);

      // Detail lookup works by trigger ID and falls back to task ID.
      const byTrigger = await host.getScheduleDetail(created.trigger.id);
      const byTask = await host.getScheduleDetail(created.task.id);
      expect(byTrigger?.trigger.id).toBe(created.trigger.id);
      expect(byTask?.trigger.id).toBe(created.trigger.id);

      // Briefing time syncs for morning/evening system triggers.
      await host.updateSchedule("sys_morning_briefing", { cronExpr: "15 7 * * *" });
      await host.updateSchedule("sys_evening_briefing", { cronExpr: "30 22 * * *" });
      const bot = await getBotProfile(hub.db);
      expect(bot.briefing_time).toBe("07:15");
      expect(bot.evening_briefing_time).toBe("22:30");

      // System trigger cannot be deleted by trigger ID or task ID fallback.
      const morningDetail = await host.getScheduleDetail("sys_morning_briefing");
      expect(morningDetail).not.toBeNull();
      expect(await host.removeSchedule(morningDetail!.trigger.id)).toEqual({
        ok: false,
        reason: "is_system",
      });
      expect(await host.removeSchedule("sys_morning_briefing")).toEqual({
        ok: false,
        reason: "is_system",
      });

      // Removing last trigger of a routine task deletes the task as well.
      expect(await host.removeSchedule(created.trigger.id)).toEqual({ ok: true });
      expect(await getTaskRow(hub.db, created.task.id)).toBeNull();
    });
  });
});
