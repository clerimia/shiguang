import type { AssistantMessage } from "@earendil-works/pi-ai";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DailyGenerationError,
  generateCompanionDiary,
  generateDailyBriefing,
  type DailyBriefingInput,
} from "../src/agent/daily";
import {
  classifyProviderFailure,
  createShiguangModels,
  emptyUsage,
  isManualFixReason,
  isMockAllowed,
  isMockEnv,
  MOCK_MODEL_ID,
  MOCK_PROVIDER_ID,
  ModelError,
  parseRetryAfterSeconds,
  readAssistantErrorMeta,
  resolveModelRef,
} from "../src/agent/pi-providers";
import { ModelGuard } from "../src/durable/model-guard";
import { initializeSchema, seedDatabase } from "../src/durable/schema";
import { getConfigRow, getSetting, setSetting } from "../src/durable/repos/settings";
import {
  createTaskRow,
  createTaskRunRow,
  enqueueTaskRunIdempotent,
  getTaskRow,
  getTaskRunRow,
  listTaskRunRows,
  mapTaskRun,
  parseArtifactRefs,
  parseExecutionContext,
  updateTaskRow,
} from "../src/durable/repos/tasks";
import { createTriggerRow, getTriggerRow } from "../src/durable/repos/triggers";
import type { SqliteDatabase } from "../src/durable/sqlite";
import { TaskScheduler, type ModelGate } from "../src/durable/task-scheduler";
import type { Env } from "../src/env";
import { testModelConfig } from "../src/services/connection-test";
import {
  MODEL_OUTAGE_STATE_KEY,
  readModelTestRetryAt,
  resolveRuntimeModel,
} from "../src/services/runtime-config";

const NOW = Date.parse("2026-12-27T04:00:00.000Z");
const TEST_SECRET = "test-session-secret-please-change-0123456789";

async function withDb(fn: (db: SqliteDatabase) => Promise<void>): Promise<void> {
  const bindings = testEnv as unknown as Env;
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  await runInDurableObject(stub, async (_instance, state) => {
    const db = new DurableObjectSqliteDatabase(state.storage);
    await db.exec("PRAGMA foreign_keys = ON;");
    await initializeSchema(db);
    await seedDatabase(db, NOW);
    await fn(db);
  });
}

const makeEnv = (overrides: Partial<Env> = {}): Env =>
  ({
    SESSION_SECRET: TEST_SECRET,
    TIMEZONE: "Asia/Shanghai",
    ...overrides,
  }) as Env;

const makeOpenAiEnv = () =>
  makeEnv({
    LLM_PROVIDER: "openai_compatible",
    LLM_BASE_URL: "https://model.test/v1",
    LLM_API_KEY: "synthetic-key",
    LLM_MODEL: "gpt-4o-mini",
  });

const successfulModelResponse = () =>
  Response.json({
    id: "chatcmpl_1",
    model: "gpt-4o-mini",
    choices: [{ finish_reason: "stop", message: { content: "1" } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });

const modelFailureResponse = (status: number, code: string, headers?: HeadersInit) =>
  Response.json({ error: { code } }, { status, ...(headers ? { headers } : {}) });

const makeMessage = (
  stopReason: AssistantMessage["stopReason"],
  errorMessage?: string,
  text = "ok",
): AssistantMessage => ({
  role: "assistant",
  content: text ? [{ type: "text", text }] : [],
  api: "shiguang-test",
  provider: "test",
  model: "test-model",
  stopReason,
  ...(errorMessage ? { errorMessage } : {}),
  usage: { ...emptyUsage(), input: 3, output: 2, totalTokens: 5 },
  timestamp: NOW,
});

const makeBriefingInput = (): DailyBriefingInput => ({
  date: "2026-12-27",
  period: "morning",
  timezone: "Asia/Shanghai",
  botName: "拾光",
  profile: {
    version: 2,
    interests: ["摄影", "徒步"],
    introduction: "喜欢周末出门拍照",
    observations: ["最近常关注胶片色彩"],
    promptText: "明确兴趣：摄影、徒步",
  },
  preference: "",
  recentMoments: [],
  tasks: [],
  routines: [],
  memoryIndex: "",
});

describe("Strict real-model enforcement", () => {
  it("forbids mock selection and fallback when ALLOW_MOCK_LLM is unset", () =>
    withDb(async (db) => {
      const prodEnv = makeEnv();
      expect(isMockAllowed(prodEnv)).toBe(false);
      expect(isMockEnv({ LLM_PROVIDER: "mock" })).toBe(false);
      expect(isMockEnv({})).toBe(false);

      expect(() => resolveModelRef({}, "balanced")).toThrow(ModelError);
      try {
        resolveModelRef({ LLM_PROVIDER: "mock" }, "balanced");
      } catch (err) {
        expect(err).toBeInstanceOf(ModelError);
        expect((err as ModelError).reason).toBe("not_configured");
      }

      const models = createShiguangModels({});
      expect(models.getModel(MOCK_PROVIDER_ID, MOCK_MODEL_ID)).toBeUndefined();

      const resolved = await resolveRuntimeModel(db, prodEnv);
      expect(resolved.provider).not.toBe("mock");
      expect(resolved.modelEnv.LLM_PROVIDER).not.toBe("mock");
      expect(resolved.view.availability).toBe("unconfigured");
      expect(resolved.view.reason).toBe("not_configured");

      await expect(resolveRuntimeModel(db, prodEnv, { provider: "mock" })).rejects.toMatchObject({
        status: 400,
        code: "MOCK_MODEL_FORBIDDEN",
      });

      const mockTest = await testModelConfig(db, prodEnv, { provider: "mock" });
      expect(mockTest.ok).toBe(false);
      expect(mockTest.reason).toBe("not_configured");
    }));

  it("allows mock only when ALLOW_MOCK_LLM === 'true'", () =>
    withDb(async (db) => {
      const devEnv = makeEnv({ ALLOW_MOCK_LLM: "true", LLM_PROVIDER: "mock" });
      expect(isMockAllowed(devEnv)).toBe(true);
      expect(isMockEnv({ ALLOW_MOCK_LLM: "true", LLM_PROVIDER: "mock" })).toBe(true);
      expect(resolveModelRef({ ALLOW_MOCK_LLM: "true" }, "balanced")).toEqual({
        provider: MOCK_PROVIDER_ID,
        modelId: MOCK_MODEL_ID,
      });
      expect(
        createShiguangModels({ ALLOW_MOCK_LLM: "true" }).getModel(MOCK_PROVIDER_ID, MOCK_MODEL_ID),
      ).toBeDefined();
      const resolved = await resolveRuntimeModel(db, devEnv);
      expect(resolved.provider).toBe("mock");
      expect(resolved.view.availability).toBe("ready");
    }));
});

describe("Verification fingerprinting and draft test isolation", () => {
  it("tracks fingerprint, invalidates on config change, and isolates draft tests", () =>
    withDb(async (db) => {
      const env = makeEnv();

      // Save real OpenAI config -> unverified initially.
      const saved = await resolveRuntimeModel(
        db,
        env,
        { provider: "openai", api_key: "sk-good-key-123456", model: "gpt-4o-mini" },
        true,
        NOW,
      );
      expect(saved.view.availability).toBe("unverified");

      // Draft test with failing key does NOT mutate saved state.
      const draftFail = await testModelConfig(
        db,
        env,
        { api_key: "sk-bad-draft-999999" },
        {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                error: {
                  code: "invalid_api_key",
                  message: "Incorrect API key sk-bad-draft-999999",
                },
              }),
              { status: 401, headers: { "content-type": "application/json" } },
            ),
        },
      );
      expect(draftFail.ok).toBe(false);
      expect(draftFail.reason).toBe("auth_failed");
      expect(draftFail.error).not.toContain("sk-bad-draft-999999");

      const afterDraftFail = await resolveRuntimeModel(db, env);
      expect(afterDraftFail.view.availability).toBe("unverified");
      expect(afterDraftFail.view.reason).toBeUndefined();

      await setSetting(db, MODEL_OUTAGE_STATE_KEY, JSON.stringify({ since: NOW }), NOW);
      let recorded = 0;
      const okTest = await testModelConfig(
        db,
        env,
        {},
        {
          now: NOW + 1000,
          onRecorded: async () => {
            recorded++;
            expect(await getSetting(db, MODEL_OUTAGE_STATE_KEY)).toBeNull();
          },
          fetchImpl: async () => successfulModelResponse(),
        },
      );
      expect(okTest.ok).toBe(true);
      expect(recorded).toBe(1);

      const ready = await resolveRuntimeModel(db, env);
      expect(ready.view.availability).toBe("ready");

      // Draft test overriding model does NOT overwrite saved ready state.
      const draftSuccess = await testModelConfig(
        db,
        env,
        { model: "gpt-4.1" },
        {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                error: { code: "model_not_found", message: "model gpt-4.1 not found" },
              }),
              { status: 404, headers: { "content-type": "application/json" } },
            ),
        },
      );
      expect(draftSuccess.ok).toBe(false);
      expect(draftSuccess.reason).toBe("invalid_model");
      expect((await resolveRuntimeModel(db, env)).view.availability).toBe("ready");

      // Changing budget or thinking_level preserves verification.
      const budgetUpdated = await resolveRuntimeModel(
        db,
        env,
        { daily_token_budget: 50_000, thinking_level: "low" },
        true,
        NOW + 2000,
      );
      expect(budgetUpdated.view.availability).toBe("ready");

      // Changing model invalidates verification.
      const modelChanged = await resolveRuntimeModel(
        db,
        env,
        { model: "gpt-4o" },
        true,
        NOW + 3000,
      );
      expect(modelChanged.view.availability).toBe("unverified");

      // A live budget block takes precedence over the connection-test cooldown.
      const failed = await testModelConfig(
        db,
        env,
        {},
        {
          now: NOW + 4000,
          fetchImpl: async () =>
            modelFailureResponse(429, "rate_limit_error", { "Retry-After": "45" }),
        },
      );
      expect(failed).toMatchObject({ ok: false, reason: "rate_limited", retry_after: 45 });
      const blockedView = await resolveRuntimeModel(db, env, {}, false, NOW + 4000);
      expect(blockedView.view.availability).toBe("blocked");
      expect(blockedView.view.reason).toBe("rate_limited");
      expect(blockedView.view.retry_after).toBe(45);

      const dailyView = await resolveRuntimeModel(db, env, {}, false, NOW + 4000, {
        held: false,
        dailyExhausted: true,
      });
      expect(dailyView.view.availability).toBe("blocked");
      expect(dailyView.view.reason).toBe("daily_limit");
    }));
});

describe("Connection-test concurrency and recovery", () => {
  it.each([true, false])("ignores a stale result after replacing the saved model (ok=%s)", (ok) =>
    withDb(async (db) => {
      const env = makeOpenAiEnv();
      const outage = JSON.stringify({ since: NOW + 1000, reason: "auth_failed" });
      let replacement;
      let recorded = false;
      let requestedModel;
      const response = await testModelConfig(
        db,
        env,
        {},
        {
          now: NOW,
          onRecorded: async () => {
            recorded = true;
          },
          fetchImpl: async (_input, init) => {
            requestedModel = JSON.parse(String(init?.body)).model;
            await resolveRuntimeModel(db, env, { model: "gpt-4o" }, true, NOW + 1000);
            replacement = await getConfigRow(db, "model_config");
            await setSetting(db, MODEL_OUTAGE_STATE_KEY, outage, NOW + 1000);
            return ok ? successfulModelResponse() : modelFailureResponse(401, "invalid_api_key");
          },
        },
      );
      expect(response).toMatchObject({ ok, model: "gpt-4o-mini" });
      expect(requestedModel).toBe("gpt-4o-mini");
      expect(recorded).toBe(false);
      expect(replacement).toBeDefined();
      expect(await getConfigRow(db, "model_config")).toEqual(replacement);
      expect(await getSetting(db, MODEL_OUTAGE_STATE_KEY)).toBe(outage);
      expect((await resolveRuntimeModel(db, env)).view.availability).toBe("unverified");
    }),
  );

  it("does not overwrite verification already recorded by an overlapping test", () =>
    withDb(async (db) => {
      const env = makeOpenAiEnv();
      const older = await testModelConfig(
        db,
        env,
        {},
        {
          now: NOW,
          fetchImpl: async () => {
            const newer = await testModelConfig(
              db,
              env,
              {},
              {
                now: NOW + 1000,
                fetchImpl: async () => successfulModelResponse(),
              },
            );
            expect(newer.ok).toBe(true);
            return modelFailureResponse(401, "invalid_api_key");
          },
        },
      );
      expect(older).toMatchObject({ ok: false, reason: "auth_failed" });
      expect((await resolveRuntimeModel(db, env)).view.availability).toBe("ready");
    }));

  it("preserves an outage updated while a successful test was in flight", () =>
    withDb(async (db) => {
      const env = makeOpenAiEnv();
      let now = NOW;
      const oldOutage = JSON.stringify({ since: NOW, reason: "unavailable" });
      const newOutage = JSON.stringify({ since: NOW, reason: "auth_failed" });
      await setSetting(db, MODEL_OUTAGE_STATE_KEY, oldOutage, now);
      const response = await testModelConfig(
        db,
        env,
        {},
        {
          now: () => now,
          fetchImpl: async () => {
            now += 1000;
            await setSetting(db, MODEL_OUTAGE_STATE_KEY, newOutage, now);
            return successfulModelResponse();
          },
        },
      );
      expect(response.ok).toBe(true);
      expect(await getSetting(db, MODEL_OUTAGE_STATE_KEY)).toBe(newOutage);
      const saved = await resolveRuntimeModel(db, env, {}, false, now, {
        held: true,
        dailyExhausted: false,
        reason: "auth_failed",
      });
      expect(saved.view).toMatchObject({ availability: "blocked", reason: "auth_failed" });
    }));

  it("keeps a draft test isolated even if the draft becomes the saved config during the request", () =>
    withDb(async (db) => {
      const env = makeOpenAiEnv();
      const draft = { model: "gpt-4o" };
      const response = await testModelConfig(db, env, draft, {
        now: NOW,
        fetchImpl: async () => {
          await resolveRuntimeModel(db, env, draft, true, NOW + 1000);
          return successfulModelResponse();
        },
      });
      expect(response).toMatchObject({ ok: true, model: draft.model });
      expect((await resolveRuntimeModel(db, env)).view.availability).toBe("unverified");
    }));

  it("discards a result if the environment's effective model changes without a row update", () =>
    withDb(async (db) => {
      const env = makeOpenAiEnv();
      const response = await testModelConfig(
        db,
        env,
        {},
        {
          now: NOW,
          fetchImpl: async () => {
            env.LLM_MODEL = "gpt-4o";
            return successfulModelResponse();
          },
        },
      );
      expect(response).toMatchObject({ ok: true, model: "gpt-4o-mini" });
      expect(await getConfigRow(db, "model_config")).toBeNull();
      expect((await resolveRuntimeModel(db, env)).view).toMatchObject({
        model: "gpt-4o",
        availability: "unverified",
      });
    }));

  it.each([
    {
      verified: true,
      header: "30",
      seconds: 30,
      status: 429,
      reason: "rate_limited",
      after: "ready",
    },
    {
      verified: false,
      header: undefined,
      seconds: 300,
      status: 503,
      reason: "unavailable",
      after: "unverified",
    },
  ])(
    "expires a $reason cooldown and returns to $after",
    ({ verified, header, seconds, status, reason, after }) =>
      withDb(async (db) => {
        const env = makeOpenAiEnv();
        let now = NOW;
        if (verified) {
          const success = await testModelConfig(
            db,
            env,
            {},
            {
              now: () => now,
              fetchImpl: async () => successfulModelResponse(),
            },
          );
          expect(success.ok).toBe(true);
        }
        const guard = new ModelGuard(db, {
          now: () => now,
          timezone: "Asia/Shanghai",
          notify: async () => undefined,
          recovered: async () => undefined,
          complete: async () => {
            throw new Error("connection-test cooldown must not trigger a provider probe");
          },
        });
        const failed = await testModelConfig(
          db,
          env,
          {},
          {
            now: () => now,
            fetchImpl: async () => {
              now += 2000;
              return modelFailureResponse(
                status,
                reason,
                header ? { "Retry-After": header } : undefined,
              );
            },
          },
        );
        expect(failed).toMatchObject({ ok: false, reason });
        const retryAt = now + seconds * 1000;
        const readView = async () => (await resolveRuntimeModel(db, env, {}, false, now)).view;
        expect(await readView()).toMatchObject({
          availability: "blocked",
          reason,
          retry_after: seconds,
        });
        expect(await readModelTestRetryAt(db)).toBe(retryAt);
        expect(await guard.nextProbe()).toBeUndefined();

        const task = await createTaskRow(
          db,
          { kind: "one_off", title: "提醒", prompt: "提醒", status: "scheduled" },
          now,
        );
        await createTriggerRow(
          db,
          { taskId: task.id, triggerKind: "once", fireAt: now, timezone: "UTC" },
          now,
        );
        const scheduler = new TaskScheduler({
          db,
          now: () => now,
          getModelGate: async () => {
            const view = await readView();
            if (view.availability === "ready") return { status: "ready" };
            if (view.availability === "unverified") {
              return { status: "manual_fix", reason: "not_configured" };
            }
            return { status: "transient_block", reason: view.reason ?? "unavailable" };
          },
          executeTaskRun: async () => undefined,
          cancelActiveRunsForTask: async () => undefined,
        });
        expect((await scheduler.tickTriggers()).enqueued).toBe(1);
        expect(await scheduler.drainQueue()).toMatchObject({ blocked: true, started: 0 });

        now = retryAt - 1;
        expect(await readView()).toMatchObject({ availability: "blocked", retry_after: 1 });
        now = retryAt;
        const expired = await readView();
        expect(expired.availability).toBe(after);
        expect(expired.reason).toBeUndefined();
        expect(expired.retry_after).toBeUndefined();
        expect(await guard.probe("alarm")).toBe("healthy");
        if (verified) {
          expect(await scheduler.drainQueue()).toMatchObject({ blocked: false, started: 1 });
        } else {
          expect(await scheduler.drainQueue()).toMatchObject({
            blocked: true,
            skippedManualFix: 1,
          });
          await testModelConfig(
            db,
            env,
            {},
            {
              now,
              fetchImpl: async () => successfulModelResponse(),
            },
          );
          expect(await scheduler.drainQueue()).toMatchObject({ blocked: false, started: 0 });
        }
      }),
  );

  it("keeps manual-fix failures blocked after a provider Retry-After has elapsed", () =>
    withDb(async (db) => {
      const env = makeOpenAiEnv();
      expect(
        (
          await testModelConfig(
            db,
            env,
            {},
            {
              now: NOW,
              fetchImpl: async () => successfulModelResponse(),
            },
          )
        ).ok,
      ).toBe(true);
      const failure = await testModelConfig(
        db,
        env,
        {},
        {
          now: NOW + 1000,
          fetchImpl: async () =>
            modelFailureResponse(429, "insufficient_quota", { "Retry-After": "15" }),
        },
      );
      expect(failure).toMatchObject({ ok: false, reason: "insufficient_balance" });
      const view = (
        await resolveRuntimeModel(db, env, {}, false, NOW + 60_000, {
          held: false,
          dailyExhausted: false,
          reason: "rate_limited",
          retryAfter: 30,
        })
      ).view;
      expect(view).toMatchObject({ availability: "blocked", reason: "insufficient_balance" });
      expect(view.retry_after).toBeUndefined();
      await testModelConfig(
        db,
        env,
        {},
        {
          now: NOW + 61_000,
          fetchImpl: async () => modelFailureResponse(503, "unavailable"),
        },
      );
      expect((await resolveRuntimeModel(db, env, {}, false, NOW + 62_000)).view).toMatchObject({
        availability: "blocked",
        reason: "insufficient_balance",
      });
      expect(await readModelTestRetryAt(db)).toBeUndefined();
    }));

  it("cancels a probe body that exceeds the byte limit", () =>
    withDb(async (db) => {
      let canceled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("insufficient_quota".padEnd(8193, " ")));
        },
        cancel() {
          canceled = true;
        },
      });
      const response = await testModelConfig(
        db,
        makeOpenAiEnv(),
        {},
        {
          now: NOW,
          fetchImpl: async () => new Response(body, { status: 429 }),
        },
      );
      expect(canceled).toBe(true);
      expect(response).toMatchObject({ ok: false, reason: "insufficient_balance" });
    }));
});

describe("Structured error classification & Retry-After parsing", () => {
  it("distinguishes balance/quota exhaustion from rate limits even on HTTP 429", () => {
    const quota429 = classifyProviderFailure(
      429,
      {
        error: {
          code: "insufficient_quota",
          message: "You exceeded your current quota, please check your plan and billing details.",
        },
      },
      new Headers({ "Retry-After": "120" }),
      NOW,
    );
    expect(quota429).toEqual({
      marker: "billing",
      reason: "insufficient_balance",
      retryAfterSec: 120,
    });
    expect(isManualFixReason(quota429.reason)).toBe(true);

    const rate429 = classifyProviderFailure(
      429,
      { error: { type: "rate_limit_error", message: "Too many requests per minute." } },
      new Headers({ "retry-after": "15" }),
      NOW,
    );
    expect(rate429).toEqual({
      marker: "rate limit",
      reason: "rate_limited",
      retryAfterSec: 15,
    });
    expect(isManualFixReason(rate429.reason)).toBe(false);

    const httpDate = new Date(NOW + 42_000).toUTCString();
    expect(parseRetryAfterSeconds(httpDate, NOW)).toBe(42);
    expect(parseRetryAfterSeconds(new Date(NOW - 5_000).toUTCString(), NOW)).toBe(0);
    expect(parseRetryAfterSeconds("not-a-date", NOW)).toBeUndefined();

    expect(
      classifyProviderFailure(400, {
        error: { message: "Your credit balance is too low to access the API." },
      }).reason,
    ).toBe("insufficient_balance");
    expect(classifyProviderFailure(401, { error: { type: "authentication_error" } }).reason).toBe(
      "auth_failed",
    );
    expect(
      classifyProviderFailure(404, { error: { type: "not_found_error", message: "model: bad-m" } })
        .reason,
    ).toBe("invalid_model");
    expect(classifyProviderFailure(503, "Service Unavailable").reason).toBe("unavailable");
  });
});

describe("daily.ts strict generation", () => {
  it("throws DailyGenerationError instead of returning mock text when !isMock", async () => {
    const input = makeBriefingInput();
    await expect(
      generateDailyBriefing(
        {
          isMock: false,
          guard: {
            text: async () => undefined,
            getStatus: async () => ({ held: true, dailyExhausted: false, reason: "auth_failed" }),
          },
        },
        input,
      ),
    ).rejects.toMatchObject({ name: "DailyGenerationError", reason: "auth_failed" });

    await expect(
      generateCompanionDiary(
        {
          isMock: false,
          guard: {
            text: async () => "not-json",
          },
        },
        {
          date: "2026-12-27",
          botName: "拾光",
          recentMoments: [],
          chatUserMessages: [],
          chatOutboxMessages: [],
          tasks: [],
          memoryIndex: "",
        },
      ),
    ).rejects.toBeInstanceOf(DailyGenerationError);

    await expect(
      generateDailyBriefing(
        {
          isMock: true,
          allowMock: false,
          guard: { text: async () => undefined },
        },
        input,
      ),
    ).rejects.toMatchObject({ reason: "not_configured" });

    const mockResult = await generateDailyBriefing(
      {
        isMock: true,
        allowMock: true,
        guard: { text: async () => undefined },
      },
      input,
    );
    expect(mockResult.period).toBe("morning");
    expect(mockResult.sections.length).toBeGreaterThan(0);
  });
});

describe("ModelGuard manual-fix vs transient outage semantics", () => {
  it("does not schedule alarm probes for manual-fix errors and clears via clearOutage()", () =>
    withDb(async (db) => {
      let probes = 0;
      const guard = new ModelGuard(db, {
        now: () => NOW,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => undefined,
        complete: async () => {
          probes++;
          return makeMessage("stop");
        },
      });

      await guard.observe(makeMessage("error", "billing"), "chat", {
        reason: "insufficient_balance",
      });
      expect(await guard.isHeld()).toBe(true);
      expect(await guard.nextProbe()).toBeUndefined();
      expect(await guard.getStatus()).toEqual({
        held: true,
        dailyExhausted: false,
        reason: "insufficient_balance",
      });
      expect(await guard.probe("alarm")).toBe("cooldown");
      expect(probes).toBe(0);

      // Daily budget remains enforced after clearOutage().
      await setSetting(db, "daily_token_limit", 1, NOW);
      await guard.clearOutage();
      expect(await guard.getStatus()).toEqual({
        held: false,
        dailyExhausted: true,
        reason: "daily_limit",
      });
    }));

  it("tracks rate_limited retryAfterMs without holding and clears on recovery", () =>
    withDb(async (db) => {
      let now = NOW;
      const guard = new ModelGuard(db, {
        now: () => now,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => undefined,
        complete: async () => makeMessage("stop"),
      });

      await guard.observe(makeMessage("error", "rate limit"), "chat", {
        reason: "rate_limited",
        retryAfterSec: 30,
      });
      expect(await guard.isHeld()).toBe(false);
      expect(await guard.getStatus()).toEqual({
        held: false,
        dailyExhausted: false,
        reason: "rate_limited",
        retryAfterMs: 30_000,
      });
      now += 31_000;
      expect(await guard.getStatus()).toEqual({ held: false, dailyExhausted: false });
    }));

  it("enforces rate_limited retryAfter in check() and computeAvailability() without a hold", () =>
    withDb(async (db) => {
      let now = NOW;
      const guard = new ModelGuard(db, {
        now: () => now,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => undefined,
        complete: async () => makeMessage("stop"),
      });
      const failed = {
        ...makeMessage("error", "rate limit"),
        shiguangErrorMeta: { reason: "rate_limited", retryAfterSec: 30 },
      };
      expect(readAssistantErrorMeta(failed)).toEqual({ reason: "rate_limited", retryAfterSec: 30 });
      expect(readAssistantErrorMeta(makeMessage("error", "rate limit"))).toBeUndefined();
      expect(readAssistantErrorMeta({ shiguangErrorMeta: { reason: "bogus" } })).toBeUndefined();
      await guard.observe(failed, "chat", readAssistantErrorMeta(failed));
      expect(await guard.isHeld()).toBe(false);

      await expect(guard.check(false)).rejects.toMatchObject({
        reason: "rate_limited",
        retryAfterSec: 30,
      });

      const status = await guard.getStatus();
      const mockEnv = makeEnv({ ALLOW_MOCK_LLM: "true", LLM_PROVIDER: "mock" });
      const blocked = await resolveRuntimeModel(db, mockEnv, {}, false, now, {
        held: status.held,
        dailyExhausted: status.dailyExhausted,
        ...(status.reason !== undefined ? { reason: status.reason } : {}),
        retryAfter: Math.ceil((status.retryAfterMs ?? 0) / 1000),
      });
      expect(blocked.view.availability).toBe("blocked");
      expect(blocked.view.reason).toBe("rate_limited");
      expect(blocked.view.retry_after).toBe(30);

      now += 31_000;
      await expect(guard.check(false)).resolves.toBeUndefined();
    }));

  it("preserves explicit insufficient_balance reason over the coarse billing marker", () =>
    withDb(async (db) => {
      const guard = new ModelGuard(db, {
        now: () => NOW,
        timezone: "Asia/Shanghai",
        notify: async () => undefined,
        recovered: async () => undefined,
        complete: async () => makeMessage("stop"),
      });
      const failed = {
        ...makeMessage("error", "billing"),
        shiguangErrorMeta: { reason: "insufficient_balance" },
      };
      await guard.observe(failed, "chat", readAssistantErrorMeta(failed));
      expect((await guard.getStatus()).reason).toBe("insufficient_balance");
    }));
});

describe("TaskScheduler gating, folding, recovery & Wave 1 task repos", () => {
  it.each(["resume", "misfire", "overlap", "manual_fix", "cancelled"])(
    "handles a model gate change after claim: %s",
    async (outcome) => {
      const bindings = testEnv as unknown as Env;
      const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
      await runInDurableObject(stub, async (instance, state) => {
        await instance.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        await db.run("UPDATE task_triggers SET enabled = 0, next_fire_at = NULL");
        const now = Date.now();
        const task = await createTaskRow(
          db,
          { kind: "one_off", title: "retry", prompt: "test" },
          now,
        );
        const trigger = await createTriggerRow(
          db,
          {
            taskId: task.id,
            triggerKind: "once",
            fireAt: now,
            misfireGraceMs: outcome === "misfire" ? 10_000 : 120_000,
          },
          now,
        );
        const hub = instance as unknown as {
          getModelGate(): Promise<ModelGate>;
          guard: ModelGuard;
          startWorkerConversation(): Promise<void>;
        };
        const gate = hub.getModelGate.bind(hub);
        let checks = 0;
        let starts = 0;
        hub.startWorkerConversation = async () => {
          starts++;
        };
        hub.getModelGate = async () => {
          // Timer, initial drain, and pre-claim gate pass; the execution gate sees the failure.
          if (++checks === 4) {
            if (outcome === "manual_fix") return { status: "manual_fix", reason: "auth_failed" };
            if (outcome === "cancelled") {
              const [run] = await listTaskRunRows(db, task.id);
              await db.run("UPDATE task_runs SET status = 'cancelled' WHERE id = ?", run!.id);
            }
            await hub.guard.observe(makeMessage("error", "rate limit"), "chat", {
              reason: "rate_limited",
              retryAfterSec: 30,
            });
          }
          return gate();
        };
        const first = await instance.tickScheduler();
        const [run] = await listTaskRunRows(db, task.id);
        expect(starts).toBe(0);
        if (outcome === "manual_fix") {
          expect(run).toMatchObject({ status: "skipped", skip_reason: "auth_failed" });
          return;
        }
        if (outcome === "cancelled") {
          expect(run?.status).toBe("cancelled");
          return;
        }
        expect(first).toMatchObject({ blocked: true, blockReason: "rate_limited", started: 0 });
        expect(run).toMatchObject({ status: "queued", skip_reason: null, completed_at: null });
        expect(await getTaskRow(db, task.id)).toMatchObject({
          status: "queued",
          latest_run_id: run!.id,
        });
        const retryAt = await hub.guard.nextWake(now);
        expect(retryAt).toBeGreaterThan(now);
        expect(await state.storage.getAlarm()).toBe(retryAt);
        expect(await instance.tickScheduler()).toMatchObject({ blocked: true, started: 0 });
        if (outcome === "overlap") {
          await createTaskRunRow(
            db,
            { taskId: task.id, sessionKind: "task", status: "waiting" },
            now,
          );
        }
        await instance.advanceClock(31_000);
        await instance.alarm();
        expect(await getTriggerRow(db, trigger.id)).toMatchObject({ enabled: 0 });
        expect(await getTaskRunRow(db, run!.id)).toMatchObject(
          outcome === "resume"
            ? { status: "running" }
            : { status: "skipped", skip_reason: outcome },
        );
        expect(starts).toBe(outcome === "resume" ? 1 : 0);
        expect(await hub.guard.nextWake(now + 31_000)).toBeUndefined();
      });
    },
  );

  it("skips manual_fix triggers without backlog and terminates queued runs via skipQueuedModelRuns", () =>
    withDb(async (db) => {
      const now = Date.parse("2026-12-27T01:00:00.000Z");
      let gate: ModelGate = { status: "manual_fix", reason: "not_configured" };
      const started: string[] = [];

      const cronTask = await createTaskRow(
        db,
        {
          kind: "routine",
          title: "巡检",
          prompt: "p",
          crons: ["0 * * * *"],
          sourceArtifactRefs: [{ artifact_id: "art_1", version: 2 }],
          executionScope: "memory_import",
          authorizedMachineIds: ["mac_a", "mac_a"],
        },
        now,
      );
      expect(parseArtifactRefs(cronTask.source_artifact_refs_json)).toEqual([
        { artifact_id: "art_1", version: 2 },
      ]);
      expect(cronTask.execution_scope).toBe("memory_import");
      expect(JSON.parse(cronTask.authorized_machine_ids_json)).toEqual(["mac_a"]);

      const updated = await updateTaskRow(
        db,
        cronTask.id,
        { authorized_machine_ids: ["mac_b"] },
        now + 10,
      );
      expect(updated?.id).toBe(cronTask.id);
      expect(JSON.parse((await getTaskRow(db, cronTask.id))!.authorized_machine_ids_json)).toEqual([
        "mac_b",
      ]);

      const cronTrigger = await createTriggerRow(
        db,
        {
          taskId: cronTask.id,
          triggerKind: "cron",
          cronExpr: "0 * * * *",
          timezone: "UTC",
          nextFireAt: now,
        },
        now,
      );
      const onceTask = await createTaskRow(
        db,
        { kind: "one_off", title: "一次提醒", prompt: "r", status: "scheduled" },
        now,
      );
      const onceTrigger = await createTriggerRow(
        db,
        { taskId: onceTask.id, triggerKind: "once", fireAt: now, timezone: "UTC" },
        now,
      );

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        getModelGate: async () => gate,
        executeTaskRun: async (run) => {
          started.push(run.id);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      const tick = await scheduler.tickTriggers();
      expect(tick.enqueued).toBe(0);
      expect(tick.skippedModelUnavailable).toBe(2);
      expect((await listTaskRunRows(db, cronTask.id))[0]).toMatchObject({
        status: "skipped",
        skip_reason: "not_configured",
      });
      expect((await getTriggerRow(db, cronTrigger.id))?.next_fire_at).toBe(now + 3_600_000);
      expect((await getTriggerRow(db, onceTrigger.id))?.enabled).toBe(0);

      // Pre-existing queued run terminated when config is lost.
      gate = { status: "ready" };
      const queued = await createTaskRunRow(
        db,
        {
          taskId: onceTask.id,
          sessionKind: "task",
          status: "queued",
          executionScope: "memory_import",
          executionContext: {
            note_path: "imports/n1.md",
            r2_key: "memory/imports/n1.md",
            source_artifact_refs: [{ artifact_id: "art_1", version: 1 }],
            authorized_machine_ids: ["mac_a"],
          },
        },
        now,
      );
      expect(parseExecutionContext(queued.execution_context_json)).toEqual({
        note_path: "imports/n1.md",
        r2_key: "memory/imports/n1.md",
        source_artifact_refs: [{ artifact_id: "art_1", version: 1 }],
        authorized_machine_ids: ["mac_a"],
      });
      expect(mapTaskRun(queued, [{ artifact_id: "art_1", version: 1 }]).artifact_refs).toEqual([
        { artifact_id: "art_1", version: 1 },
      ]);
      expect("artifact_ids" in mapTaskRun(queued)).toBe(false);

      expect(await scheduler.skipQueuedModelRuns("auth_failed")).toBe(1);
      expect(await getTaskRunRow(db, queued.id)).toMatchObject({
        status: "skipped",
        skip_reason: "auth_failed",
      });
      expect(started).toHaveLength(0);
    }));

  it("folds transient_block cycles to latest run and skips expired once/cron and disabled triggers on recovery", () =>
    withDb(async (db) => {
      let now = Date.parse("2026-12-27T01:00:00.000Z");
      let gate: ModelGate = { status: "transient_block", reason: "rate_limited" };
      const started: string[] = [];

      const task = await createTaskRow(
        db,
        { kind: "routine", title: "周期", prompt: "c", crons: ["0 * * * *"] },
        now,
      );
      const trigger = await createTriggerRow(
        db,
        {
          taskId: task.id,
          triggerKind: "cron",
          cronExpr: "0 * * * *",
          timezone: "UTC",
          misfireGraceMs: 30 * 60_000,
          nextFireAt: now,
        },
        now,
      );
      const onceTask = await createTaskRow(
        db,
        { kind: "one_off", title: "过期一次", prompt: "o", status: "scheduled" },
        now,
      );
      const onceTrigger = await createTriggerRow(
        db,
        {
          taskId: onceTask.id,
          triggerKind: "once",
          fireAt: now,
          timezone: "UTC",
          misfireGraceMs: 30 * 60_000,
        },
        now,
      );
      const disabledTask = await createTaskRow(
        db,
        { kind: "routine", title: "将停用", prompt: "d", crons: ["0 * * * *"] },
        now,
      );
      const disabledTrigger = await createTriggerRow(
        db,
        {
          taskId: disabledTask.id,
          triggerKind: "cron",
          cronExpr: "0 * * * *",
          timezone: "UTC",
          nextFireAt: now,
        },
        now,
      );

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        getModelGate: async () => gate,
        executeTaskRun: async (run) => {
          started.push(run.id);
        },
        cancelActiveRunsForTask: async () => undefined,
      });

      // Cycle 1 queued during transient block.
      await scheduler.tickTriggers();
      const firstCronRun = (await listTaskRunRows(db, task.id))[0]!;
      const expiredOnceRun = (await listTaskRunRows(db, onceTask.id))[0]!;
      const disabledCronRun = (await listTaskRunRows(db, disabledTask.id))[0]!;
      expect(firstCronRun.status).toBe("queued");

      // Disable disabledTrigger while its run is queued.
      await db.run(`UPDATE task_triggers SET enabled = 0 WHERE id = ?`, disabledTrigger.id);

      // Cycle 2 arrives at +60m while still transiently blocked -> supersedes cycle 1.
      now += 3_600_000;
      await scheduler.tickTriggers();
      const cronRuns = await listTaskRunRows(db, task.id);
      const secondCronRun = cronRuns.find((r) => r.id !== firstCronRun.id)!;
      expect(await getTaskRunRow(db, firstCronRun.id)).toMatchObject({
        status: "skipped",
        skip_reason: "superseded",
      });
      expect(secondCronRun.status).toBe("queued");

      // Manually insert another duplicate queued run to confirm drainQueue also keeps latest only.
      const thirdCronRun = await enqueueTaskRunIdempotent(
        db,
        {
          taskId: task.id,
          triggerId: trigger.id,
          dedupeKey: `trigger:${trigger.id}:${now + 60_000}`,
          plannedAt: now + 60_000,
          status: "queued",
        },
        now + 60_000,
      );

      // Recover at +61m (expiredOnceRun is 61m old > 30m grace; thirdCronRun is fresh).
      now += 60_000;
      gate = { status: "ready" };
      const drain = await scheduler.drainQueue();
      expect(drain.blocked).toBe(false);
      expect(drain.started).toBe(1);
      expect(drain.skippedExpired).toBe(1);
      expect(drain.skippedDisabled).toBe(1);
      expect(drain.foldedSuperseded).toBeGreaterThanOrEqual(1);
      expect(started).toEqual([thirdCronRun.run.id]);
      expect(await getTaskRunRow(db, expiredOnceRun.id)).toMatchObject({
        status: "skipped",
        skip_reason: "misfire",
      });
      expect(await getTaskRunRow(db, disabledCronRun.id)).toMatchObject({
        status: "skipped",
        skip_reason: "trigger_disabled",
      });
      expect(await getTaskRunRow(db, secondCronRun.id)).toMatchObject({
        status: "skipped",
        skip_reason: "superseded",
      });
      expect((await getTriggerRow(db, onceTrigger.id))?.enabled).toBe(0);

      // Draining again never replays skipped/failed/cancelled runs.
      const replay = await scheduler.drainQueue();
      expect(replay.started).toBe(0);
    }));
});
