import type {
  ModelConfig,
  ModelConfigUpdate,
  ModelProvider,
  ThinkingLevel,
} from "@shiguang/shared";
import { extractModelCapabilities, lookupPiModel } from "../agent/model-catalog";
import { isMockEnv, resolveModelRef } from "../agent/pi-providers";
import { getConfigRow, compareAndSetConfig } from "../durable/repos/settings";
import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { ApiError, badRequest } from "../lib/errors";
import { isPaidModelsDisabled } from "../lib/staging-safety";
import {
  readConnectorSecret,
  readJsonConfig,
  saveJsonConfig,
  updateEncryptedSecret,
} from "./config-store";
import {
  evaluateModelLimits,
  getModelStatus,
  modelFailureFrom,
  modelFailureMessages,
  modelFingerprint,
  type ModelFailure,
  type ModelStatus,
  type ModelVerification,
} from "./model-availability";

export interface StoredTierModels {
  fast?: string;
  balanced?: string;
  deep?: string;
}

export interface StoredModelConfig {
  verification?: ModelVerification;
  testedFingerprint?: string;
  testedAt?: number;
  provider?: ModelProvider | null;
  base_url?: string;
  model?: string;
  thinking_level?: ThinkingLevel | null;
  tier_models?: StoredTierModels;
  api_key_enc?: string;
  key_origin?: string;
  daily_token_budget?: number | null;
}

const MODEL_KEY = "model_config";

export const OPENAI_OFFICIAL_URL = "https://api.openai.com/v1";
export const ANTHROPIC_OFFICIAL_URL = "https://api.anthropic.com";

function envProvider(env: Env): ModelProvider {
  const provider = env.LLM_PROVIDER?.trim().toLowerCase();
  if (provider === "mock") return "mock";
  if (provider === "openai_compatible") return provider;
  if (provider === "anthropic" || provider === "openai") return provider;
  return !env.LLM_API_KEY?.trim() && env.ANTHROPIC_API_KEY?.trim() ? "anthropic" : "openai";
}

export function defaultDailyBudget(env: Env): number | null {
  const value = Number(env.DAILY_TOKEN_BUDGET);
  return env.DAILY_TOKEN_BUDGET?.trim() && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeEndpoint(value: string): string {
  if (!value) return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest("模型服务地址无效");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["https:", "http:"].includes(url.protocol)
  ) {
    throw badRequest("模型服务地址无效");
  }
  return url.toString().replace(/\/+$/, "");
}

function mergeTierModels(
  previous: StoredTierModels | undefined,
  patch: ModelConfigUpdate["tier_models"],
): StoredTierModels | undefined {
  if (patch === undefined) return previous;
  const merged: StoredTierModels = { ...previous };
  for (const tier of ["fast", "balanced", "deep"] as const) {
    const val = patch[tier];
    if (val === undefined) continue;
    const trimmed = val.trim();
    if (trimmed) merged[tier] = trimmed;
    else delete merged[tier];
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export async function readModelConfigRevision(db: SqliteExecutor): Promise<string | null> {
  return (await getConfigRow(db, MODEL_KEY))?.value_json ?? null;
}

export async function readDailyTokenBudget(db: SqliteExecutor, env: Env): Promise<number | null> {
  const { stored } = await readJsonConfig<StoredModelConfig>(db, MODEL_KEY);
  return stored.daily_token_budget ?? defaultDailyBudget(env);
}

async function computeStoredFingerprint(
  env: Env,
  stored: StoredModelConfig,
): Promise<string | undefined> {
  if (isPaidModelsDisabled(env)) return undefined;
  const fallbackProvider = envProvider(env);
  const requested = stored.provider ?? fallbackProvider;
  const disabledMock =
    requested === "mock" && !isMockEnv({ APP_ENV: env.APP_ENV, LLM_PROVIDER: requested });
  const activeProvider: ModelProvider = disabledMock ? "openai" : requested;
  if (activeProvider === "mock") return undefined;
  const anthropic = activeProvider === "anthropic";
  const defaultUrl = anthropic
    ? ANTHROPIC_OFFICIAL_URL
    : activeProvider === "openai"
      ? OPENAI_OFFICIAL_URL
      : "";
  const sameFamily =
    anthropic === (fallbackProvider === "anthropic") && fallbackProvider !== "mock";
  const fallbackUrl = normalizeEndpoint((sameFamily && env.LLM_BASE_URL?.trim()) || defaultUrl);
  let baseUrl: string;
  try {
    baseUrl = normalizeEndpoint(stored.base_url || fallbackUrl);
  } catch {
    return undefined;
  }
  const fallbackKey = anthropic ? env.ANTHROPIC_API_KEY : env.LLM_API_KEY;
  const secret = await readConnectorSecret(env, stored.api_key_enc, fallbackKey);
  if (!secret.value || !baseUrl) return undefined;
  const tm = stored.tier_models;
  const activeEnv = {
    APP_ENV: env.APP_ENV,
    LLM_PROVIDER: activeProvider,
    LLM_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: anthropic ? secret.value : undefined,
    LLM_API_KEY: !anthropic ? secret.value : undefined,
    AGENT_MODEL:
      !stored.model && !tm?.deep && (anthropic || sameFamily) ? env.AGENT_MODEL : undefined,
    LLM_MODEL: stored.model || (sameFamily ? env.LLM_MODEL : undefined),
    LLM_MODEL_FAST: tm?.fast || stored.model || (sameFamily ? env.LLM_MODEL_FAST : undefined),
    LLM_MODEL_BALANCED:
      tm?.balanced || stored.model || (sameFamily ? env.LLM_MODEL_BALANCED : undefined),
    LLM_MODEL_DEEP: tm?.deep || stored.model || (sameFamily ? env.LLM_MODEL_DEEP : undefined),
    LLM_THINKING_LEVEL: stored.thinking_level ?? undefined,
  };
  return modelFingerprint(
    activeProvider,
    baseUrl,
    secret.value,
    (["fast", "balanced", "deep"] as const).map((tier) => resolveModelRef(activeEnv, tier).modelId),
    activeEnv.LLM_THINKING_LEVEL,
  );
}

export async function resolveRuntimeModel(
  db: SqliteExecutor,
  env: Env,
  input: ModelConfigUpdate = {},
  persist = false,
  now = Date.now(),
) {
  const { raw, stored } = await readJsonConfig<StoredModelConfig>(db, MODEL_KEY);
  const {
    api_key,
    tier_models,
    thinking_level,
    provider: selected,
    model,
    base_url,
    daily_token_budget,
  } = input;
  const next: StoredModelConfig = {
    ...stored,
    ...(selected !== undefined ? { provider: selected } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(base_url !== undefined ? { base_url } : {}),
    ...(daily_token_budget !== undefined ? { daily_token_budget } : {}),
    api_key_enc: await updateEncryptedSecret(env, stored.api_key_enc, api_key),
    ...(tier_models !== undefined
      ? { tier_models: mergeTierModels(stored.tier_models, tier_models) }
      : {}),
  };
  if (thinking_level !== undefined) {
    if (thinking_level === null) delete next.thinking_level;
    else next.thinking_level = thinking_level;
  }
  const fallbackProvider = envProvider(env);
  if (
    api_key === "" &&
    input.provider === undefined &&
    input.base_url === undefined &&
    ((stored.provider && stored.provider !== fallbackProvider) || stored.base_url)
  ) {
    delete next.provider;
    delete next.base_url;
    if (input.model === undefined) delete next.model;
    if (tier_models === undefined) delete next.tier_models;
  }
  const requested = next.provider ?? fallbackProvider;
  const disabledMock =
    requested === "mock" && !isMockEnv({ APP_ENV: env.APP_ENV, LLM_PROVIDER: requested });
  if (disabledMock && input.provider === "mock" && persist)
    throw badRequest("仅开发环境可用模拟模型");
  const provider: ModelProvider = disabledMock ? "openai" : requested;
  if (
    input.provider &&
    input.provider !== "mock" &&
    input.base_url === undefined &&
    stored.provider &&
    stored.provider !== "mock" &&
    (stored.provider === "anthropic") !== (provider === "anthropic")
  ) {
    delete next.base_url;
    if (input.model === undefined) delete next.model;
    if (tier_models === undefined) delete next.tier_models;
  }
  const anthropic = provider === "anthropic";
  const mock = provider === "mock";
  const defaultUrl = anthropic
    ? ANTHROPIC_OFFICIAL_URL
    : provider === "openai"
      ? OPENAI_OFFICIAL_URL
      : "";
  const sameFamily =
    !mock && anthropic === (fallbackProvider === "anthropic") && fallbackProvider !== "mock";
  const fallbackUrl = normalizeEndpoint((sameFamily && env.LLM_BASE_URL?.trim()) || defaultUrl);
  const baseUrl = mock ? "" : normalizeEndpoint(next.base_url || fallbackUrl);
  const fallbackKey = anthropic ? env.ANTHROPIC_API_KEY : env.LLM_API_KEY;
  const paidModelsDisabled = isPaidModelsDisabled(env);
  const secret =
    paidModelsDisabled || disabledMock || mock
      ? await readConnectorSecret(env)
      : await readConnectorSecret(env, next.api_key_enc, fallbackKey);
  if (api_key !== undefined) {
    next.key_origin = api_key && baseUrl ? new URL(baseUrl).origin : undefined;
  }
  if (!mock && secret.value && baseUrl) {
    const origin = next.api_key_enc ? next.key_origin : fallbackUrl && new URL(fallbackUrl).origin;
    if (origin !== new URL(baseUrl).origin) throw badRequest("更换服务地址时请重新录入密钥");
  }
  if (persist && secret.value && !baseUrl) throw badRequest("请填写兼容服务地址");
  const active = !mock && Boolean(secret.value && baseUrl);
  const tm = next.tier_models;
  const modelEnv = {
    APP_ENV: env.APP_ENV,
    LLM_PROVIDER: provider,
    LLM_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: active && anthropic ? secret.value : undefined,
    LLM_API_KEY: active && !anthropic ? secret.value : undefined,
    AGENT_MODEL:
      !next.model && !tm?.deep && (anthropic || sameFamily) ? env.AGENT_MODEL : undefined,
    LLM_MODEL: next.model || (sameFamily ? env.LLM_MODEL : undefined),
    LLM_MODEL_FAST: tm?.fast || next.model || (sameFamily ? env.LLM_MODEL_FAST : undefined),
    LLM_MODEL_BALANCED:
      tm?.balanced || next.model || (sameFamily ? env.LLM_MODEL_BALANCED : undefined),
    LLM_MODEL_DEEP: tm?.deep || next.model || (sameFamily ? env.LLM_MODEL_DEEP : undefined),
    LLM_THINKING_LEVEL: next.thinking_level ?? undefined,
  };
  const balancedModelId =
    mock || active
      ? resolveModelRef(modelEnv, "balanced").modelId
      : tm?.balanced || next.model || env.LLM_MODEL || "";
  const catalogMatch =
    !mock && balancedModelId
      ? lookupPiModel(balancedModelId, provider === "openai_compatible" ? undefined : provider)
      : null;
  const tierModelList = active
    ? (["fast", "balanced", "deep"] as const).map((tier) => resolveModelRef(modelEnv, tier).modelId)
    : null;
  const fingerprint = tierModelList
    ? await modelFingerprint(
        provider,
        baseUrl,
        secret.value!,
        tierModelList,
        modelEnv.LLM_THINKING_LEVEL,
      )
    : undefined;
  const hasDraftInput = Object.keys(input).length > 0 && !persist;
  const inputChangesCredentials =
    hasDraftInput &&
    (stored.api_key_enc !== next.api_key_enc ||
      stored.provider !== next.provider ||
      stored.base_url !== next.base_url ||
      stored.model !== next.model ||
      JSON.stringify(stored.tier_models) !== JSON.stringify(next.tier_models) ||
      stored.thinking_level !== next.thinking_level);
  let isDraft = false;
  if (inputChangesCredentials && fingerprint !== undefined) {
    const activeFp = await computeStoredFingerprint(env, stored);
    isDraft = fingerprint !== activeFp;
  }
  if (persist) {
    if (fingerprint && stored.testedFingerprint === fingerprint) {
      const testedAt =
        typeof stored.testedAt === "number" && Number.isFinite(stored.testedAt)
          ? stored.testedAt
          : undefined;
      next.verification = {
        fingerprint,
        id: crypto.randomUUID(),
        ...(testedAt !== undefined ? { verifiedAt: testedAt } : {}),
      };
    } else if (!fingerprint || stored.verification?.fingerprint !== fingerprint) {
      delete next.verification;
    }
    delete next.testedFingerprint;
    delete next.testedAt;
  }
  const verificationId =
    next.verification?.fingerprint === fingerprint ? next.verification?.id : undefined;
  const verifiedAt =
    !mock &&
    verificationId &&
    typeof next.verification?.verifiedAt === "number" &&
    Number.isFinite(next.verification.verifiedAt)
      ? next.verification.verifiedAt
      : null;
  const budget = next.daily_token_budget ?? defaultDailyBudget(env);
  const { status, retryAt } = mock
    ? { status: { availability: "ready" } as ModelStatus, retryAt: null }
    : secret.error
      ? { status: { availability: "blocked", reason: "auth_failed" } as ModelStatus, retryAt: null }
      : await evaluateModelLimits(
          db,
          getModelStatus(fingerprint, next.verification, now),
          verificationId,
          next.verification?.retryAt,
          budget,
          env.TIMEZONE ?? "UTC",
          now,
        );
  const view: ModelConfig & ModelStatus = {
    ...status,
    configured: active,
    source: secret.source,
    masked_key: secret.masked,
    provider,
    base_url: baseUrl,
    model: balancedModelId,
    thinking_level: next.thinking_level ?? null,
    tier_models: {
      fast: tm?.fast ?? "",
      balanced: tm?.balanced ?? "",
      deep: tm?.deep ?? "",
    },
    active_capabilities: catalogMatch ? extractModelCapabilities(catalogMatch) : null,
    daily_token_budget: budget,
  };
  if (persist) await saveJsonConfig(db, MODEL_KEY, raw, next, Boolean(next.api_key_enc), now);
  const expected = persist ? JSON.stringify(next) : raw;
  const isCurrent = async (tx: SqliteExecutor) =>
    ((await getConfigRow(tx, MODEL_KEY))?.value_json ?? null) === expected;
  const recordModelResult = async (failure?: ModelFailure, draft = false) => {
    if (!fingerprint) return false;
    const updated = { ...(persist ? next : stored) };
    const finished = Date.now();
    if (draft) {
      if (!failure) {
        updated.testedFingerprint = fingerprint;
        updated.testedAt = finished;
      } else if (updated.testedFingerprint === fingerprint) {
        delete updated.testedFingerprint;
        delete updated.testedAt;
      } else return true;
    } else {
      updated.verification = {
        fingerprint,
        id: crypto.randomUUID(),
        verifiedAt: finished,
        ...(failure ? { failure: modelFailureFrom(failure) } : {}),
        ...(failure?.retry_after !== undefined
          ? { retryAt: finished + failure.retry_after * 1000 }
          : {}),
      };
      if (updated.testedFingerprint === fingerprint) {
        delete updated.testedFingerprint;
        delete updated.testedAt;
      }
    }
    return compareAndSetConfig(
      db,
      MODEL_KEY,
      expected,
      JSON.stringify(updated),
      Boolean(updated.api_key_enc),
      finished,
    );
  };
  return {
    view,
    modelEnv: { ...modelEnv, MODEL_STATUS: status },
    isMock: mock,
    isDraft,
    retryAt,
    fingerprint,
    verificationId,
    verifiedAt,
    isCurrent,
    recordModelResult,
    provider,
    baseUrl,
    apiKey: active ? secret.value : undefined,
    isOfficialEndpoint:
      (provider === "anthropic" && baseUrl === ANTHROPIC_OFFICIAL_URL) ||
      (provider === "openai" && baseUrl === OPENAI_OFFICIAL_URL),
  };
}

export async function assertModelReady(db: SqliteExecutor, env: Env, now = Date.now()) {
  const snapshot = await resolveRuntimeModel(db, env, {}, false, now);
  if (snapshot.view.availability !== "ready") {
    const reason = snapshot.view.reason ?? "not_configured";
    throw new ApiError(503, reason, modelFailureMessages[reason]);
  }
  return snapshot;
}
