import { describe, expect, it, vi } from "vitest";
import { ModelGuard, type ModelGuardStore } from "../src/durable/model-guard";
import type { SqliteDatabase } from "../src/durable/sqlite";
import {
  ANTHROPIC_LIGHT_PROVIDER_ID,
  emptyUsage,
  isMockEnv,
  MOCK_MODEL_ID,
  MOCK_PROVIDER_ID,
  ModelError,
  OPENAI_LIGHT_PROVIDER_ID,
  rejectPayload,
  requireModelReady,
  resolveModelRef,
} from "../src/lib/model-providers";
import {
  applyModelLimits,
  evaluateModelLimits,
  MODEL_OUTAGE_KEY,
  readModelOutage,
  type ModelAvailabilityStore,
} from "../src/services/model-availability";

const fakeDb = {
  transaction: async (work: (tx: SqliteDatabase) => Promise<unknown>) => work(fakeDb),
  run: async () => {},
} as unknown as SqliteDatabase;

describe("lib/model-providers", () => {
  it("keeps HD-06 isMockEnv boundary strict to development + mock", () => {
    expect(isMockEnv({ APP_ENV: "development", LLM_PROVIDER: "mock" })).toBe(true);
    expect(isMockEnv({ APP_ENV: "development", LLM_PROVIDER: " MOCK " })).toBe(true);
    expect(isMockEnv({ APP_ENV: "development", LLM_PROVIDER: "openai" })).toBe(false);
    expect(isMockEnv({ APP_ENV: "test", LLM_PROVIDER: "mock" })).toBe(false);
    expect(isMockEnv({ APP_ENV: "production", LLM_PROVIDER: "mock" })).toBe(false);
    expect(isMockEnv({ LLM_PROVIDER: "mock" })).toBe(false);
    expect(isMockEnv({})).toBe(false);
  });

  it("resolves model refs across mock, openai, openai_compatible, and anthropic", () => {
    expect(resolveModelRef({ APP_ENV: "development", LLM_PROVIDER: "mock" }, "fast")).toEqual({
      provider: MOCK_PROVIDER_ID,
      modelId: MOCK_MODEL_ID,
    });
    expect(() =>
      resolveModelRef({ APP_ENV: "production", LLM_PROVIDER: "mock" }, "balanced"),
    ).toThrow("not_configured");
    expect(
      resolveModelRef(
        { LLM_PROVIDER: "openai", LLM_API_KEY: "sk-test", LLM_MODEL_FAST: "gpt-4.1-mini" },
        "fast",
      ),
    ).toEqual({
      provider: OPENAI_LIGHT_PROVIDER_ID,
      modelId: "gpt-4.1-mini",
    });
    expect(() =>
      resolveModelRef({ LLM_PROVIDER: "openai_compatible", LLM_API_KEY: "sk-test" }, "balanced"),
    ).toThrow("not_configured");
    expect(
      resolveModelRef(
        {
          LLM_PROVIDER: "anthropic",
          ANTHROPIC_API_KEY: "sk-ant-test",
          LLM_MODEL_DEEP: "claude-opus-4-6",
        },
        "deep",
      ),
    ).toEqual({
      provider: ANTHROPIC_LIGHT_PROVIDER_ID,
      modelId: "claude-opus-4-6",
    });
  });

  it("normalizes ModelError, requireModelReady, and rejectPayload", () => {
    expect(() => requireModelReady({ availability: "ready" })).not.toThrow();
    expect(() =>
      requireModelReady({ availability: "blocked", reason: "rate_limited", retry_after: 42 }),
    ).toThrowError(ModelError);

    const err = new ModelError("rate_limited", undefined, 42);
    expect(err.message).toBe("rate limit");
    expect(err.reason).toBe("rate_limited");
    expect(rejectPayload(err)).toEqual({
      payload: { shiguangBlocked: "rate_limited", retry_after: 42 },
    });
    expect(rejectPayload(new Error("boom"))).toEqual({
      payload: { shiguangBlocked: "request rejected" },
    });
  });
});

describe("port injection for model-availability and ModelGuard", () => {
  it("supports explicit ModelAvailabilityStore without global binding", async () => {
    const now = Date.parse("2026-12-30T10:00:00.000Z");
    const values = new Map<string, string>([
      [
        MODEL_OUTAGE_KEY,
        JSON.stringify({
          scope: "v1",
          reason: "unavailable",
          failures: 3,
          since: now - 10_000,
          nextProbe: now + 60_000,
        }),
      ],
    ]);
    const store: ModelAvailabilityStore = {
      getSetting: vi.fn(async (_db, key) => values.get(key) ?? null),
      tokensInRange: vi.fn(async () => 120),
    };

    const outage = await readModelOutage(fakeDb, "v1", store);
    expect(outage.failures).toBe(3);
    expect(store.getSetting).toHaveBeenCalledWith(fakeDb, MODEL_OUTAGE_KEY);

    const evaluated = await evaluateModelLimits(
      fakeDb,
      { availability: "ready" },
      "v1",
      undefined,
      100,
      "UTC",
      now,
      store,
    );
    expect(evaluated.status).toMatchObject({ availability: "blocked", reason: "daily_limit" });
    expect(store.tokensInRange).toHaveBeenCalledTimes(1);

    const applied = await applyModelLimits(
      fakeDb,
      { availability: "ready" },
      "v1",
      200,
      "UTC",
      now,
      store,
    );
    expect(applied).toMatchObject({ availability: "blocked", reason: "unavailable" });
  });

  it("delegates all persistence through ModelGuardStore", async () => {
    const now = Date.parse("2026-12-30T10:00:00.000Z");
    const kv = new Map<string, string>();
    const store: ModelGuardStore = {
      getSetting: vi.fn(async (_db, key) => kv.get(key) ?? null),
      getSettingNumber: vi.fn(async (_db, key, fallback = 0) =>
        kv.has(key) ? Number(kv.get(key)) : fallback,
      ),
      setSetting: vi.fn(async (_db, key, value) => {
        kv.set(key, String(value));
      }),
      deleteSetting: vi.fn(async (_db, key) => {
        kv.delete(key);
      }),
      accrueUsage: vi.fn(async () => true),
      recordRunTrace: vi.fn(async () => "trace_1"),
      tokensInRange: vi.fn(async () => 0),
    };
    const notify = vi.fn(async () => {});
    const guard = new ModelGuard(fakeDb, {
      store,
      now: () => now,
      timezone: "UTC",
      notify,
      recovered: async () => {},
      complete: async () => ({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "test",
        provider: "test",
        model: "test",
        stopReason: "stop",
        usage: emptyUsage(),
        timestamp: now,
      }),
    });

    await guard.observe(
      { stopReason: "error", errorMessage: "billing", usage: emptyUsage() },
      "main_chat",
    );
    expect(store.recordRunTrace).toHaveBeenCalledTimes(1);
    expect(store.setSetting).toHaveBeenCalled();
    expect(await guard.isHeld()).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
