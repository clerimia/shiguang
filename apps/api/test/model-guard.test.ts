import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { emptyUsage, ModelError } from "../src/agent/pi-providers";
import { ModelGuard } from "../src/durable/model-guard";
import { accrueUsage, recordRunTrace, tokensInRange } from "../src/durable/repos/sessions";
import { migrate } from "../src/durable/schema";
import { setSetting } from "../src/durable/repos/settings";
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

describe("ModelGuard", () => {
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

  it("enforces a local-day token quota and allows the next local day", async () => {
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
      await setSetting(db, "daily_token_limit", 5, NOW);
      await guard.observe(message("stop"), "briefing");

      await expect(guard.check(true)).rejects.toMatchObject({ message: "daily_limit" });
      expect(notifications).toEqual([
        {
          id: `daily:${Date.parse("2026-12-17T16:00:00.000Z")}`,
          text: "今天的用量已到上限，我们明天再聊。",
        },
      ]);

      await expect(guard.check(true)).rejects.toMatchObject({ message: "daily_limit" });
      expect(notifications).toHaveLength(2);
      expect(notifications[1]).toEqual(notifications[0]);

      const nextLocalDay = Date.parse("2026-12-18T16:00:00.000Z");
      const nextDayGuard = new ModelGuard(db, {
        now: () => nextLocalDay,
        timezone: "Asia/Shanghai",
        notify: async (id, text) => {
          notifications.push({ id, text });
        },
        recovered: async () => undefined,
        complete: async () => message("stop"),
      });
      await expect(nextDayGuard.check(true)).resolves.toBeUndefined();
    });
  });

  it("claims each probe once and stops after six hours without releasing a failed hold", async () => {
    await withDatabase(async (db) => {
      let now = NOW;
      const calls: number[] = [];
      const guard = new ModelGuard(db, {
        now: () => now,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => {
          throw new Error("unexpected recovery");
        },
        complete: async (_system, _input, tokens) => {
          calls.push(tokens);
          return message("error", "billing");
        },
      });
      await guard.observe(message("error", "billing"), "chat");
      now += 300_000;
      await Promise.all([guard.probe(), guard.probe()]);
      expect(calls).toEqual([1]);
      expect(await guard.nextProbe()).toBe(NOW + 600_000);
      now = NOW + 6 * 3600_000 + 1;
      await guard.probe();
      expect(calls).toEqual([1]);
      expect(await guard.nextProbe()).toBeUndefined();
      expect(await guard.isHeld()).toBe(true);
      const manual = await Promise.all([guard.probe("manual"), guard.probe("manual")]);
      expect(manual.sort()).toEqual(["cooldown", "failed"]);
      expect(calls).toEqual([1, 1]);
      expect(await guard.isHeld()).toBe(true);
      expect(await guard.nextProbe()).toBeUndefined();
      now += 300_000;
      await guard.probe();
      expect(calls).toEqual([1, 1]);
      expect(await guard.probe("manual")).toBe("failed");
      expect(calls).toEqual([1, 1, 1]);
    });
  });

  it("probes a hold once the interval elapses and clears it on recovery", async () => {
    await withDatabase(async (db) => {
      let now = NOW;
      const recoveries: number[] = [];
      const replies: AssistantMessage[] = [];
      const guard = new ModelGuard(db, {
        now: () => now,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async (since) => {
          recoveries.push(since);
        },
        complete: async () => replies.shift() ?? message("stop"),
      });

      await guard.observe(message("error", "billing"), "main_chat");
      const since = NOW;
      expect(await guard.nextProbe()).toBe(NOW + 5 * 60_000);

      replies.push(message("stop"));
      await guard.probe();
      expect(recoveries).toEqual([]);

      now = NOW + 5 * 60_000;
      replies.push(message("stop"));
      await guard.probe();
      expect(recoveries).toEqual([since]);
      expect(await guard.isHeld()).toBe(false);
    });
  });
});

describe("session token accounting", () => {
  it("does not count replayed errors toward the breaker or the next local day", async () => {
    const hubs = (env as unknown as Env).USER_HUB;
    const stub = hubs.get(hubs.idFromName(crypto.randomUUID()));
    const run = { id: "run_error", sessionId: "main", source: "chat", request: "8:1" };
    const failure = message("error", "server error");
    await runInDurableObject(stub, async (instance) => {
      await instance.bootstrap();
      await instance.advanceClock(NOW - instance["now"]());
      await instance["guard"].observe(failure, run);
      await instance["guard"].observe(failure, { ...run, request: "8:2" });
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance) => {
      await instance.bootstrap();
      const midnight = Date.parse("2026-12-18T16:00:00Z");
      await instance.advanceClock(midnight + 60_000 - instance["now"]());
      const guard = instance["guard"];
      const db = instance["db"];
      await guard.observe(failure, run);
      expect(await guard.isHeld()).toBe(false);
      expect(await tokensInRange(db, midnight - 86_400_000, midnight)).toBe(10);
      expect(await tokensInRange(db, midnight, midnight + 86_400_000)).toBe(0);
      await guard.observe(failure, { ...run, request: "8:3" });
      expect(await guard.isHeld()).toBe(true);
      expect(await tokensInRange(db, midnight, midnight + 86_400_000)).toBe(5);
    });
  });

  it("upgrades an open v6 trace without charging its recorded attempts again", async () => {
    await withDatabase(async (db) => {
      await db.exec("DROP TABLE IF EXISTS run_generation_requests");
      await db.exec("DELETE FROM schema_migrations WHERE version > 6");
      await db.run(
        `INSERT INTO run_traces(id,session_id,trigger_source,tokens_used,outcome,created_at,requests_json)
        VALUES ('legacy','main','chat',11,'deferred',?,'["11:1","11:2"]')`,
        NOW,
      );
      await migrate(db);
      const run = { id: "legacy", sessionId: "main", source: "chat", request: "11:1" };
      expect(await accrueUsage(db, run, 7, NOW, NOW + 1)).toBe(false);
      expect(await accrueUsage(db, { ...run, request: "12:1" }, 3, NOW, NOW + 2)).toBe(true);
      expect(await tokensInRange(db, NOW, NOW + 10)).toBe(14);
      expect(await db.get("SELECT requests_json FROM run_traces WHERE id='legacy'")).toEqual({
        requests_json: null,
      });
    });
  });

  it("keeps the original request receipts when a finished run replays after eviction", async () => {
    const hubs = (env as unknown as Env).USER_HUB;
    const stub = hubs.get(hubs.idFromName(crypto.randomUUID()));
    const run = { id: "run_replay", sessionId: "main", source: "chat", request: "5:1" };
    const input = {
      channel: "chat",
      parts: [{ type: "text" as const, text: "原始回答" }],
      notified: true,
      isFinal: true,
      runAnswerId: "1:7",
      lineage: {
        turn_id: "turn_1",
        trigger_type: "user_message" as const,
        trigger_source: "chat",
        origin_message_id: null,
        is_final: true,
      },
    };
    const original = await runInDurableObject(stub, async (instance) => {
      await instance.bootstrap();
      const db = instance["db"];
      await db.transaction(async (tx) => {
        await accrueUsage(tx, run, 7, NOW, NOW);
        await accrueUsage(tx, { ...run, request: "5:2" }, 4, NOW, NOW + 1);
        await recordRunTrace(
          tx,
          {
            id: run.id,
            sessionId: "main",
            triggerSource: "chat",
            batchedEventCount: 1,
            durationMs: 1,
            tokensUsed: 0,
            outcome: "sent",
          },
          NOW + 2,
        );
      });
      return instance["postMessage"](input);
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance) => {
      await instance.bootstrap();
      const db = instance["db"];
      expect(
        await db.transaction((tx) => accrueUsage(tx, run, 7, NOW + 86_400_000, NOW + 86_400_001)),
      ).toBe(false);
      expect(await tokensInRange(db, NOW, NOW + 86_400_000)).toBe(11);
      expect(await tokensInRange(db, NOW + 86_400_000, NOW + 172_800_000)).toBe(0);
      expect(
        await db.all(
          "SELECT request_id, tokens_used FROM run_generation_requests WHERE run_id=? ORDER BY request_id",
          run.id,
        ),
      ).toEqual([
        { request_id: "5:1", tokens_used: 7 },
        { request_id: "5:2", tokens_used: 4 },
      ]);
      const replay = await instance["postMessage"]({
        ...input,
        parts: [{ type: "text", text: "重复回答" }],
      });
      expect(replay).toEqual(original);
      expect(await db.get("SELECT COUNT(*) AS n FROM outbox")).toEqual({ n: 1 });
    });
  });
  it("counts each native request once and aggregates only the requested local range", async () => {
    await withDatabase(async (db) => {
      const run = { id: "run_1", sessionId: "main", source: "main_chat", request: "1:1" };
      expect(await accrueUsage(db, run, 7, NOW - 86_400_000, NOW)).toBe(true);
      expect(await accrueUsage(db, run, 7, NOW - 86_400_000, NOW + 1)).toBe(false);
      expect(await accrueUsage(db, { ...run, request: "1:2" }, 4, NOW - 86_400_000, NOW + 2)).toBe(
        true,
      );

      expect(await accrueUsage(db, run, 7, NOW - 86_400_000, NOW + 3)).toBe(false);
      expect(await tokensInRange(db, NOW - 1, NOW + 10)).toBe(11);
      expect(await tokensInRange(db, NOW + 10, NOW + 20)).toBe(0);
      expect(
        await db.runCounted(
          `INSERT OR IGNORE INTO run_generation_requests(run_id,request_id,tokens_used,created_at) VALUES (?,?,?,?)`,
          run.id,
          run.request,
          7,
          NOW + 4,
        ),
      ).toBe(0);
      expect(await accrueUsage(db, { ...run, id: "another_run" }, 1, NOW, NOW + 5)).toBe(true);
    });
  });

  it("splits a deferred run when the next generation starts on a new local day", async () => {
    await withDatabase(async (db) => {
      const previousDay = NOW - 86_400_000;
      const run = { id: "run_midnight", sessionId: "main", source: "follow_up", request: "2:1" };
      expect(await accrueUsage(db, run, 6, previousDay - 1, previousDay)).toBe(true);
      expect(await accrueUsage(db, { ...run, request: "2:2" }, 8, NOW - 1, NOW)).toBe(true);
      expect(await accrueUsage(db, run, 6, NOW - 1, NOW + 1)).toBe(false);

      const rows = await db.all<{ id: string; tokens_used: number; outcome: string }>(
        "SELECT id, tokens_used, outcome FROM run_traces WHERE id LIKE 'run_midnight%' ORDER BY created_at",
      );
      expect(rows).toEqual([
        { id: `run_midnight:${previousDay}`, tokens_used: 6, outcome: "silent" },
        { id: "run_midnight", tokens_used: 8, outcome: "deferred" },
      ]);
    });
  });
});

it("keeps ModelError usage available to the direct completion guard", async () => {
  await withDatabase(async (db) => {
    const guard = new ModelGuard(db, {
      now: () => NOW,
      timezone: "Asia/Shanghai",
      notify: async () => undefined,
      recovered: async () => undefined,
      complete: async () => {
        throw new ModelError("billing", { ...emptyUsage(), totalTokens: 9 });
      },
    });

    await guard.text("briefing", "system", "input");
    const trace = await db.get<{ tokens_used: number; outcome: string }>(
      "SELECT tokens_used, outcome FROM run_traces WHERE trigger_source = ?",
      "briefing",
    );
    expect(trace).toMatchObject({ tokens_used: 9, outcome: "failed" });
  });
});
