import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createShiguangModels,
  emptyUsage,
  ModelError,
  createRuntimeModels,
  rejectPayload,
  runtimeRef,
  isMockEnv,
  MOCK_MODEL_ID,
  MOCK_PROVIDER_ID,
  resolveModelRef,
} from "../src/agent/pi-providers";
import type { SqliteDatabase } from "../src/durable/sqlite";
import { ModelGuard } from "../src/durable/model-guard";
import { generateCompanionDiary, generateDailyBriefing } from "../src/agent/daily";
import type { Env } from "../src/env";
import { testModelConfig } from "../src/services/connection-test";
import { bindConfigStore } from "../src/services/config-store";
import { bindModelAvailabilityStore } from "../src/services/model-availability";
import { resolveRuntimeModel } from "../src/services/runtime-config";

const { settings } = vi.hoisted(() => ({ settings: new Map<string, string>() }));

vi.mock("../src/durable/repos/settings", () => ({
  getSetting: async (_db: unknown, key: string) => settings.get(key),
  setSetting: async (_db: unknown, key: string, value: string) => settings.set(key, value),
  deleteSetting: async (_db: unknown, key: string) => settings.delete(key),
  getSettingNumber: async (_db: unknown, key: string, fallback: number) =>
    Number(settings.get(key) ?? fallback),
  getConfigRow: async (_db: unknown, key: string) => ({ value_json: settings.get(key) ?? null }),
  compareAndSetConfig: async (_db: unknown, key: string, prev: string | null, value: string) => {
    if ((settings.get(key) ?? null) !== prev) return false;
    settings.set(key, value);
    return true;
  },
}));

// config-store 与 model-availability 由 UserHub 静态块绑定；本文件未导入 UserHub，需显式绑定内存桩。
const guardStore = {
  getSetting: async (_db: unknown, key: string) => settings.get(key) ?? null,
  getSettingNumber: async (_db: unknown, key: string, fallback = 0) =>
    Number(settings.get(key) ?? fallback),
  setSetting: async (_db: unknown, key: string, value: string | number | boolean) => {
    settings.set(key, String(value));
  },
  deleteSetting: async (_db: unknown, key: string) => {
    settings.delete(key);
  },
  accrueUsage: async () => true,
  recordRunTrace: async () => "trace",
  tokensInRange: async () => 0,
};
bindConfigStore({
  getConfigRow: async (_db, key) => {
    const value = settings.get(key);
    return value === undefined ? null : { value_json: value };
  },
  compareAndSetConfig: async (_db, key, expectedRaw, nextRaw) => {
    if ((settings.get(key) ?? null) !== expectedRaw) return false;
    settings.set(key, nextRaw);
    return true;
  },
});
bindModelAvailabilityStore({
  getSetting: guardStore.getSetting,
  tokensInRange: guardStore.tokensInRange,
});

vi.mock("../src/durable/repos/usage", () => ({
  tokensInRange: async () => 0,
  recordRunTrace: async () => "trace",
}));

const db = {
  transaction: async (work: (tx: SqliteDatabase) => Promise<unknown>) => work(db),
  run: async () => {},
} as unknown as SqliteDatabase;
const fetchStub = vi.fn<typeof fetch>();

beforeEach(() => {
  settings.clear();
  fetchStub.mockReset();
  vi.stubGlobal("fetch", fetchStub);
});

afterEach(() => vi.unstubAllGlobals());

it("A1 refuses implicit or forced Mock outside explicit development", async () => {
  for (const env of [
    {},
    { LLM_PROVIDER: "mock" },
    { APP_ENV: "production", LLM_PROVIDER: "mock", AUTH_MODE: "mock" },
    { APP_ENV: "test", LLM_PROVIDER: "mock" },
  ] as Env[]) {
    expect(isMockEnv(env)).toBe(false);
    expect(() => resolveModelRef(env, "balanced")).toThrow("not_configured");
    expect(createShiguangModels(env).getModel(MOCK_PROVIDER_ID, MOCK_MODEL_ID)).toBeFalsy();
    const { view, modelEnv } = await resolveRuntimeModel(db, env);
    expect(view.provider).not.toBe("mock");
    expect(isMockEnv(modelEnv)).toBe(false);
    expect(await testModelConfig(db, env, {})).toMatchObject({ ok: false });
  }
  await expect(resolveRuntimeModel(db, {} as Env, { provider: "mock" }, true)).rejects.toThrow();
  expect(settings.size).toBe(0);
  expect(fetchStub).not.toHaveBeenCalled();

  const dev = { APP_ENV: "development", LLM_PROVIDER: "mock" } as Env;
  expect(isMockEnv(dev)).toBe(true);
  expect(resolveModelRef(dev, "balanced").provider).toBe(MOCK_PROVIDER_ID);
  expect(createShiguangModels(dev).getModel(MOCK_PROVIDER_ID, MOCK_MODEL_ID)).toBeTruthy();
  expect(await testModelConfig(db, dev, {})).toMatchObject({ ok: true });
});

const configured = {
  LLM_PROVIDER: "openai",
  LLM_BASE_URL: "https://fixture.invalid/v1",
  LLM_MODEL: "test-model",
  LLM_API_KEY: "fixture-only",
} as Env;

it("A2 separates structured failures, redacts details and preserves retry seconds", async () => {
  const cases = [
    [401, "invalid_api_key", "auth_failed"],
    [403, "permission_error", "auth_failed"],
    [404, "model_not_found", "invalid_model"],
    [400, "invalid_model", "invalid_model"],
    [402, "billing_error", "insufficient_balance"],
    [429, "insufficient_quota", "insufficient_balance"],
    [429, "rate_limit_exceeded", "rate_limited"],
    [429, undefined, "rate_limited"],
    [503, "overloaded_error", "unavailable"],
  ] as const;
  for (const [status, type, reason] of cases) {
    fetchStub.mockResolvedValueOnce(
      Response.json(
        { error: { type, message: "private-provider-detail" } },
        { status, headers: { "Retry-After": "17" } },
      ),
    );
    const result = await testModelConfig(db, configured, {});
    expect(result, String(type)).toMatchObject({
      ok: false,
      reason,
      ...(["rate_limited", "unavailable"].includes(reason) ? { retry_after: 17 } : {}),
    });
    expect(JSON.stringify(result)).not.toContain("private-provider-detail");
    expect(JSON.stringify(result)).not.toContain("fixture-only");
  }
  fetchStub.mockRejectedValueOnce(new Error("private-provider-detail"));
  const failed = await testModelConfig(db, configured, {});
  expect(failed).toMatchObject({ ok: false, reason: "unavailable" });
  expect(JSON.stringify(failed)).not.toContain("private-provider-detail");
  expect(await testModelConfig(db, {} as Env, {})).toMatchObject({ reason: "not_configured" });
});

const success = () =>
  Response.json({
    choices: [{ message: { role: "assistant", content: "1" }, finish_reason: "stop" }],
  });

it("A3 binds validation to the effective configuration, including draft saves", async () => {
  const current = async (env: Env = configured) => (await resolveRuntimeModel(db, env)).view;
  expect(await current({} as Env)).toMatchObject({
    availability: "unconfigured",
    reason: "not_configured",
  });
  expect(await current()).toMatchObject({ availability: "unverified" });
  expect(fetchStub).not.toHaveBeenCalled();
  fetchStub.mockResolvedValueOnce(success());
  expect(await testModelConfig(db, configured, {})).toMatchObject({ ok: true });
  expect(await current()).toMatchObject({ availability: "ready" });
  for (const change of [
    { LLM_API_KEY: "different" },
    { LLM_BASE_URL: "https://another.invalid/v1" },
    { LLM_MODEL: "different" },
    { LLM_MODEL_FAST: "different" },
  ]) {
    expect(await current({ ...configured, ...change })).toMatchObject({
      availability: "unverified",
    });
  }

  const draft = { model: "draft-model" };
  fetchStub.mockResolvedValueOnce(success());
  expect(await testModelConfig(db, configured, draft)).toMatchObject({ ok: true });
  expect(await current()).toMatchObject({ model: "test-model", availability: "ready" });
  const saved = await resolveRuntimeModel(db, configured, draft, true);
  expect(saved.view).toMatchObject({ model: draft.model, availability: "ready" });
  expect(JSON.stringify(saved.view)).not.toContain("fingerprint");
  expect(JSON.stringify([...settings.values()])).not.toContain("fixture-only");
  fetchStub.mockResolvedValueOnce(
    Response.json({ error: { code: "invalid_api_key" } }, { status: 401 }),
  );
  await testModelConfig(db, configured, {});
  expect(await current()).toMatchObject({ availability: "blocked", reason: "auth_failed" });
  fetchStub.mockResolvedValueOnce(success());
  await testModelConfig(db, configured, {});
  expect(await current()).toMatchObject({ availability: "ready" });
  expect(await current()).not.toHaveProperty("reason");
  await resolveRuntimeModel(db, configured, { model: "untested" }, true);
  expect(await current()).toMatchObject({ availability: "unverified" });
  expect(fetchStub).toHaveBeenCalledTimes(4);
});

it("A4 applies budget and circuit gates with one deduplicated status notice", async () => {
  let env = configured;
  const now = Date.now();
  const host = {
    store: guardStore,
    timezone: "UTC",
    now: () => now,
    notify: vi.fn(),
    recovered: vi.fn(),
    complete: vi.fn(),
    resolveModel: () => resolveRuntimeModel(db, env, {}, false, now),
  };
  const guard = new ModelGuard(db, host);
  await expect(guard.check(true)).rejects.toMatchObject({ reason: "not_configured" });
  fetchStub.mockResolvedValueOnce(success());
  await testModelConfig(db, env, {});
  const limited = await resolveRuntimeModel(db, env, { daily_token_budget: 0 }, true, now);
  expect(limited.view).toMatchObject({ availability: "blocked", reason: "daily_limit" });
  await expect(guard.check(true)).rejects.toMatchObject({ reason: "daily_limit" });
  await resolveRuntimeModel(db, env, { daily_token_budget: 100 }, true);
  await guard.check(false);

  const fail = (errorMessage: string) =>
    guard.observe({ stopReason: "error", errorMessage, usage: emptyUsage() }, "briefing");
  await fail("auth_failed");
  expect((await host.resolveModel()).view).toMatchObject({
    availability: "blocked",
    reason: "auth_failed",
  });
  expect(await guard.nextProbe()).toBeUndefined();
  fetchStub.mockResolvedValueOnce(success());
  await testModelConfig(db, env, {});
  await guard.check(false);
  for (let i = 0; i < 3; i++) await fail("server error");
  expect(await guard.isHeld()).toBe(true);
  expect(await guard.nextProbe()).toBeGreaterThan(now);
  expect((await host.resolveModel()).view).toMatchObject({
    availability: "blocked",
    reason: "unavailable",
  });

  env = {} as Env;
  expect(await guard.nextProbe()).toBeUndefined();
  await guard.probe("manual");
  expect(host.complete).not.toHaveBeenCalled();
  env = configured;
  fetchStub.mockResolvedValueOnce(success());
  await testModelConfig(db, env, {});
  expect(await guard.isHeld()).toBe(false);
  await guard.check(true);
  expect(host.notify).toHaveBeenCalledTimes(2);
  expect(host.notify.mock.calls[0]?.[0]).toMatch(/^daily:/);
  expect(host.notify.mock.calls[1]?.[0]).toMatch(/^outage:/);
  expect(host.recovered).not.toHaveBeenCalled();
});

it("A5 never turns blocked, failed or malformed daily calls into synthetic output", async () => {
  const input = {
    date: "2026-01-01",
    botName: "Bot",
    preference: "",
    focusAreas: [],
    recentMoments: [],
    memoryIndex: "",
    chatUserMessages: [],
    chatOutboxMessages: [],
    tasks: [],
    routines: [],
  };
  for (const generate of [generateDailyBriefing, generateCompanionDiary]) {
    const text = vi.fn();
    const llm = { guard: { text }, isMock: false };
    text.mockResolvedValueOnce(undefined);
    await expect(generate(llm, input)).rejects.toMatchObject({ reason: "unavailable" });
    text.mockResolvedValueOnce("not json");
    await expect(generate(llm, input)).rejects.toMatchObject({ reason: "unavailable" });
    text.mockRejectedValueOnce(new Error("private-provider-detail"));
    await expect(generate(llm, input)).rejects.toMatchObject({
      reason: "unavailable",
      message: "server error",
    });
    text.mockRejectedValueOnce(new ModelError("rate_limited", undefined, 12));
    await expect(generate(llm, input)).rejects.toMatchObject({
      reason: "rate_limited",
      retry_after: 12,
    });
    await expect(generate({ ...llm, isMock: true }, input)).rejects.toMatchObject({
      reason: "not_configured",
    });
    const dev = { ...llm, isMock: true, env: { APP_ENV: "development" } } as const;
    expect(await generate(dev, input)).toMatchObject({ date: input.date });
    expect(text).toHaveBeenCalledTimes(4);
  }
});

it("A6 ignores stale validation and generation results after a concurrent change", async () => {
  const host = {
    store: guardStore,
    timezone: "UTC",
    now: Date.now,
    notify: vi.fn(),
    recovered: vi.fn(),
    complete: vi.fn(),
    resolveModel: () => resolveRuntimeModel(db, configured),
  };
  const guard = new ModelGuard(db, host);
  const ok = { stopReason: "stop", usage: emptyUsage() } as const;
  await guard.observe(ok, "briefing", await host.resolveModel());
  const original = await host.resolveModel();
  expect(original.view.availability).toBe("ready");
  fetchStub.mockImplementationOnce(async () => {
    await resolveRuntimeModel(db, configured, { model: "changed" }, true);
    return success();
  });
  expect(await testModelConfig(db, configured, {})).toMatchObject({
    ok: false,
    reason: "unavailable",
  });
  await guard.observe(ok, "briefing", original);
  expect((await host.resolveModel()).view.availability).toBe("unverified");

  fetchStub.mockResolvedValueOnce(success());
  await testModelConfig(db, configured, {});
  const failure = { stopReason: "error", usage: emptyUsage() } as const;
  await guard.observe({ ...failure, errorMessage: "auth_failed" }, "briefing");
  await guard.observe({ ...failure, errorMessage: "server error" }, "briefing", original);
  expect((await host.resolveModel()).view).toMatchObject({
    availability: "blocked",
    reason: "auth_failed",
  });
});

it("A7 forwards a safe throttle through dispatch and reopens only after the delay", async () => {
  const failure = new ModelError("rate_limited", undefined, 17);
  expect(rejectPayload(failure).payload).toMatchObject({
    shiguangBlocked: "rate_limited",
    retry_after: 17,
  });
  let now = Date.now();
  const host = {
    store: guardStore,
    timezone: "UTC",
    now: () => now,
    notify: vi.fn(),
    recovered: vi.fn(),
    complete: vi.fn(),
    resolveModel: () => resolveRuntimeModel(db, configured, {}, false, now),
  };
  const guard = new ModelGuard(db, host);
  const models = createRuntimeModels(async () => (await host.resolveModel()).modelEnv);
  const ref = runtimeRef("balanced");
  const model = models.getModel(ref.provider, ref.modelId)!;
  const run = () =>
    models
      .streamSimple(model, {
        messages: [{ role: "user", content: "1", timestamp: now }],
      })
      .result();
  expect(await run()).toMatchObject({ stopReason: "error", reason: "not_configured" });
  expect(fetchStub).not.toHaveBeenCalled();
  fetchStub.mockResolvedValueOnce(success());
  await testModelConfig(db, configured, {});
  fetchStub.mockResolvedValueOnce(
    Response.json(
      { error: { code: "rate_limit_exceeded", message: "private-provider-detail" } },
      { status: 429, headers: { "Retry-After": "17" } },
    ),
  );
  const reply = await run();
  expect(reply).toMatchObject({
    reason: "rate_limited",
    retry_after: 17,
    errorMessage: "rate limit",
  });
  expect(JSON.stringify(reply)).not.toContain("private-provider-detail");
  await guard.observe(reply, "diary");
  now += 6000;
  await expect(guard.check(false)).rejects.toMatchObject({
    reason: "rate_limited",
    retry_after: 11,
  });
  expect(await run()).toMatchObject({ reason: "rate_limited", retry_after: 11 });
  expect(fetchStub).toHaveBeenCalledTimes(2);
  now += 11000;
  await guard.check(false);
  fetchStub.mockResolvedValueOnce(success());
  expect(await run()).toMatchObject({ stopReason: "stop" });
});
