import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initializeSchema, seedDatabase } from "../src/durable/schema";
import { upsertPushSubscription } from "../src/durable/repos/push";
import { listTaskRunRows } from "../src/durable/repos/tasks";
import { TaskScheduler } from "../src/durable/task-scheduler";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { resolveRuntimeModel } from "../src/services/model-runtime";
import { sendBriefingPush } from "../src/services/push";

const bindings = env as unknown as Env;
const BASE_NOW = Date.parse("2026-12-24T01:00:00.000Z");

beforeEach(async () => {
  await reset();
});

describe("staging safety guards", () => {
  it("blocks paid model resolution when DISABLE_PAID_MODELS=true even if API key is present", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await initializeSchema(db);
      await seedDatabase(db, BASE_NOW);

      const stagedEnv: Env = {
        ...bindings,
        APP_ENV: "production",
        LLM_PROVIDER: "openai",
        LLM_API_KEY: "sk-staging-should-not-be-used",
        DISABLE_PAID_MODELS: "true",
      };
      const resolved = await resolveRuntimeModel(db, stagedEnv, {}, false, BASE_NOW);
      expect(resolved.view.configured).toBe(false);
      expect(resolved.view.availability).toBe("unconfigured");
      expect(resolved.modelEnv.LLM_API_KEY).toBeUndefined();
      expect(resolved.modelEnv.ANTHROPIC_API_KEY).toBeUndefined();
    });
  });

  it("disables Web Push outbound delivery when DISABLE_OUTBOUND_DELIVERY=true", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await initializeSchema(db);
      await seedDatabase(db, BASE_NOW);

      await upsertPushSubscription(
        db,
        {
          endpoint: "https://push.example.invalid/sub/1",
          keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
          user_agent: "staging-test",
        },
        BASE_NOW,
      );
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const stagedEnv: Env = {
        ...bindings,
        VAPID_PUBLIC_KEY: `B${"A".repeat(86)}`,
        VAPID_PRIVATE_KEY: "A".repeat(43),
        VAPID_SUBJECT: "mailto:staging@example.invalid",
        DISABLE_OUTBOUND_DELIVERY: "true",
      };
      const readPreferences = vi.fn(async () => ({
        enabled: true,
        categories: { approval: true, briefing: true, proactive: true },
      }));
      const result = await sendBriefingPush({
        db,
        env: stagedEnv,
        event: {
          date: "2026-12-24",
          period: "morning",
          notify: true,
        },
        readPreferences,
      });
      expect(result).toEqual({ sent: 0, skipped: true });
      expect(readPreferences).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });
  });

  it("never enqueues automatic daily rhythm runs when disableSystemRhythms=true", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await initializeSchema(db);
      await seedDatabase(db, BASE_NOW);

      // Move all system rhythm triggers due immediately.
      await db.run(
        `UPDATE task_triggers SET next_fire_at = ? WHERE task_id LIKE 'sys_%'`,
        BASE_NOW - 1_000,
      );

      const executeTaskRun = vi.fn(async () => undefined);
      const scheduler = new TaskScheduler({
        db,
        now: () => BASE_NOW,
        getModelAvailability: async () => ({ availability: "ready" }),
        disableSystemRhythms: true,
        executeTaskRun,
        cancelActiveRunsForTask: async () => undefined,
      });

      const tick = await scheduler.tickTriggers();
      const drain = await scheduler.drainQueue();
      expect(tick.enqueued).toBe(0);
      expect(drain.started).toBe(0);
      expect(executeTaskRun).not.toHaveBeenCalled();

      for (const taskId of [
        "sys_morning_briefing",
        "sys_evening_briefing",
        "sys_companion_diary",
        "sys_dreaming",
      ]) {
        const runs = await listTaskRunRows(db, taskId);
        expect(runs).toHaveLength(0);
      }
    });
  });

  it("still allows passcode auth + synthetic moment write/read under staging safe flags", async () => {
    const stagedEnv: Env = {
      ...bindings,
      APP_ENV: "production",
      LLM_PROVIDER: "mock",
      DISABLE_OUTBOUND_DELIVERY: "true",
      DISABLE_PAID_MODELS: "true",
      DISABLE_AUTO_RHYTHM: "true",
    };

    const unauthRes = await app.request("/api/moments", {}, stagedEnv);
    expect(unauthRes.status).toBe(401);

    const loginRes = await app.request(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ passcode: stagedEnv.APP_PASSCODE }),
      },
      stagedEnv,
    );
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const createRes = await app.request(
      "/api/moments",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          cookie,
        },
        body: JSON.stringify({
          client_event_id: "smoke_staging_test_1",
          content: "[staging-smoke] synthetic moment",
        }),
      },
      stagedEnv,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; content: string };

    const listRes = await app.request("/api/moments?limit=10", { headers: { cookie } }, stagedEnv);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      items: Array<{ id: string; content: string }>;
    };
    expect(listBody.items.some((item) => item.id === created.id)).toBe(true);
  });
});
