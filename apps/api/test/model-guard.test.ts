import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { emptyUsage } from "../src/agent/pi-providers";
import { ModelGuard } from "../src/durable/model-guard";
import { setSetting } from "../src/durable/repos/settings";
import { accrueUsage, tokensInRange } from "../src/durable/repos/tasks";
import type { SqliteDatabase } from "../src/durable/sqlite";
import type { Env } from "../src/env";

const NOW = Date.parse("2026-12-18T04:00:00.000Z");
let databaseId = 0;

const message = (
  stopReason: AssistantMessage["stopReason"],
  errorMessage?: string,
): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: "shiguang-test",
  provider: "test",
  model: "test-model",
  stopReason,
  ...(errorMessage ? { errorMessage } : {}),
  usage: { ...emptyUsage(), input: 3, output: 2, totalTokens: 5 },
  timestamp: NOW,
});

const withDatabase = async <T>(callback: (db: SqliteDatabase) => Promise<T>): Promise<T> => {
  const bindings = env as unknown as Env;
  const id = bindings.USER_HUB.idFromName(`model-guard-test-${databaseId++}`);
  const stub = bindings.USER_HUB.get(id);
  return runInDurableObject(stub, async (instance, state) => {
    await instance.bootstrap();
    const db = new DurableObjectSqliteDatabase(state.storage);
    return callback(db);
  });
};

describe("ModelGuard (SQLite v1 usage_logs)", () => {
  it("ignores malformed persisted state", async () => {
    await withDatabase(async (db) => {
      await setSetting(db, "model_outage_state", "{broken", NOW);
      const guard = new ModelGuard(db, {
        now: () => NOW,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => undefined,
        complete: async () => message("stop"),
      });

      await expect(guard.check(true)).resolves.toBeUndefined();
      await expect(guard.isHeld()).resolves.toBe(false);
    });
  });

  it("enters a persisted hold after billing failure and de-duplicates its notice", async () => {
    await withDatabase(async (db) => {
      const notifications: Array<{ id: string; text: string }> = [];
      const guard = new ModelGuard(db, {
        now: () => NOW,
        timezone: "Asia/Shanghai",
        notify: async (id, text) => {
          notifications.push({ id, text });
        },
        recovered: async () => undefined,
        complete: async () => message("stop"),
      });

      await guard.observe(message("error", "billing"), "main_chat");
      expect(await guard.isHeld()).toBe(true);
      expect(notifications).toEqual([
        { id: `outage:${NOW}`, text: "我暂时连不上模型，稍后会自动尝试恢复。" },
      ]);

      await guard.observe(message("error", "billing"), "main_chat");
      expect(notifications).toHaveLength(1);
      await expect(guard.check(true)).rejects.toMatchObject({ message: "hold" });
    });
  });

  it("blocks check() while a rate_limited retryAfter window is active, even without a hold", async () => {
    await withDatabase(async (db) => {
      let now = NOW;
      const guard = new ModelGuard(db, {
        now: () => now,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => undefined,
        complete: async () => message("stop"),
      });

      await guard.observe(message("error", "rate limit"), "chat", {
        reason: "rate_limited",
        retryAfterSec: 20,
      });
      expect(await guard.isHeld()).toBe(false);
      await expect(guard.check(false)).rejects.toMatchObject({
        message: "rate limit",
        reason: "rate_limited",
        retryAfterSec: 20,
      });
      now += 21_000;
      await expect(guard.check(false)).resolves.toBeUndefined();
    });
  });

  it("holds after three ordinary failures while rate limits and context errors stay retryable", async () => {
    await withDatabase(async (db) => {
      const notifications: Array<{ id: string; text: string }> = [];
      const guard = new ModelGuard(db, {
        now: () => NOW,
        timezone: "Asia/Shanghai",
        notify: async (id, text) => {
          notifications.push({ id, text });
        },
        recovered: async () => undefined,
        complete: async () => message("stop"),
      });

      await guard.observe(message("error", "rate limit"), "first");
      await guard.observe(message("error", "context_length_exceeded"), "second");
      expect(await guard.isHeld()).toBe(false);

      await guard.observe(message("error", "server error"), "third");
      expect(await guard.isHeld()).toBe(false);
      await guard.observe(message("error", "invalid response"), "fourth");
      expect(await guard.isHeld()).toBe(false);
      await guard.observe(message("error", "request rejected"), "fifth");
      expect(await guard.isHeld()).toBe(true);
      expect(notifications).toHaveLength(1);
    });
  });

  it("enforces a local-day token quota and deduplicates accrueUsage by requestId", async () => {
    await withDatabase(async (db) => {
      let current = NOW;
      const notices: string[] = [];
      const guard = new ModelGuard(db, {
        now: () => current,
        timezone: "Asia/Shanghai",
        notify: async (_id, text) => {
          notices.push(text);
        },
        recovered: async () => undefined,
        complete: async () => message("stop"),
      });

      await setSetting(db, "daily_token_limit", 10, NOW);
      const first = await accrueUsage(
        db,
        {
          runId: "r1",
          requestId: "req1",
          sessionId: "main",
          source: "chat",
          inputTokens: 6,
          outputTokens: 4,
          totalTokens: 10,
        },
        NOW - 1000,
        NOW,
      );
      const dup = await accrueUsage(
        db,
        {
          runId: "r1",
          requestId: "req1",
          sessionId: "main",
          source: "chat",
          inputTokens: 6,
          outputTokens: 4,
          totalTokens: 10,
        },
        NOW - 1000,
        NOW,
      );
      expect(first).toBe(true);
      expect(dup).toBe(false);
      expect(await tokensInRange(db, NOW - 1000, NOW + 1000)).toBe(10);

      await expect(guard.check(true)).rejects.toMatchObject({ message: "daily_limit" });
      expect(notices).toHaveLength(1);

      // Next local day is unblocked.
      current = NOW + 24 * 60 * 60 * 1000;
      await expect(guard.check(true)).resolves.toBeUndefined();
    });
  });

  it("distinguishes manual-fix holds (no alarm probe) from transient backoff and supports clearOutage", async () => {
    await withDatabase(async (db) => {
      let probes = 0;
      const guard = new ModelGuard(db, {
        now: () => NOW,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => undefined,
        complete: async () => {
          probes++;
          return message("stop");
        },
      });

      await guard.observe(message("error", "billing"), "main_chat", {
        reason: "insufficient_balance",
      });
      expect(await guard.nextProbe()).toBeUndefined();
      expect(await guard.getStatus()).toEqual({
        held: true,
        dailyExhausted: false,
        reason: "insufficient_balance",
      });
      expect(await guard.probe("alarm")).toBe("cooldown");
      expect(probes).toBe(0);

      await guard.clearOutage();
      expect(await guard.getStatus()).toEqual({ held: false, dailyExhausted: false });

      await guard.observe(message("error", "rate limit"), "main_chat", {
        reason: "rate_limited",
        retryAfterSec: 45,
      });
      expect(await guard.isHeld()).toBe(false);
      expect(await guard.getStatus()).toEqual({
        held: false,
        dailyExhausted: false,
        reason: "rate_limited",
        retryAfterMs: 45_000,
      });
    });
  });
});
