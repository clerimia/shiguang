import type {
  FeishuConfig,
  FeishuConfigUpdate,
  ModelAvailability,
  ModelConfig,
  ModelConfigUpdate,
  ModelProvider,
  ModelUnavailableReason,
  SearchCapability,
  SearchCapabilityUpdate,
  MomentCaptureRotateResponse,
  MomentCaptureSettings,
  ThinkingLevel,
} from "@shiguang/shared";
import { toIso } from "@shiguang/shared";
import { extractModelCapabilities, lookupPiModel } from "../agent/model-catalog";
import { isManualFixReason, isMockAllowed, resolveModelRef } from "../agent/pi-providers";
import type { SqliteDatabase, SqliteExecutor } from "../durable/sqlite";
import { compareAndSetConfig, getConfigRow } from "../durable/repos/settings";
import type { Env } from "../env";
import { constantTimeEqual } from "../lib/crypto";
import { ApiError, badRequest, conflict } from "../lib/errors";
import { decryptSecret, encryptSecret, maskSecret, sha256Hex } from "../lib/secrets";

export { isManualFixReason, isMockAllowed };

export interface StoredTierModels {
  fast?: string;
  balanced?: string;
  deep?: string;
}

export interface StoredModelConfig {
  provider?: ModelProvider | null;
  base_url?: string;
  model?: string;
  thinking_level?: ThinkingLevel | null;
  tier_models?: StoredTierModels;
  api_key_enc?: string;
  key_origin?: string;
  daily_token_budget?: number | null;
  verified_fingerprint?: string | null;
  verified_at?: number | null;
  last_error_reason?: ModelUnavailableReason | null;
  last_error_fingerprint?: string;
  last_retry_at?: number;
}

export interface ModelGuardState {
  held: boolean;
  dailyExhausted: boolean;
  reason?: ModelUnavailableReason;
  retryAfter?: number;
}

export interface ModelVerificationResult {
  ok: boolean;
  reason?: ModelUnavailableReason;
  retry_after?: number;
}

export interface StoredSearchConfig {
  api_key_enc?: string;
  enabled?: boolean;
}

export interface StoredFeishuConfig {
  enabled?: boolean;
  app_id?: string;
  app_secret_enc?: string;
  verification_token_enc?: string;
  encrypt_key_enc?: string;
  allowed_open_id?: string;
}

const MODEL_KEY = "model_config";
export const MODEL_OUTAGE_STATE_KEY = "model_outage_state";
const DEFAULT_TEST_RETRY_MS = 5 * 60_000;
const SEARCH_KEY = "search_config";
const FEISHU_KEY = "feishu_config";
const MOMENT_CAPTURE_KEY = "moment_capture_config";

export interface StoredMomentCaptureConfig {
  token_enc?: string;
  token_preview?: string;
  updated_at?: number;
}

const MOMENT_CAPTURE_ENDPOINT = "/api/moments/capture" as const;

const formatCaptureTokenPreview = (token: string): string =>
  token.length > 11 ? `sg_cap_****${token.slice(-4)}` : "****";

export async function getMomentCaptureSettings(db: SqliteExecutor): Promise<MomentCaptureSettings> {
  const { stored } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  const enabled = Boolean(stored.token_enc);
  return {
    enabled,
    token_preview: enabled ? (stored.token_preview ?? "sg_cap_****") : null,
    updated_at: stored.updated_at ? toIso(stored.updated_at) : null,
    endpoint_path: MOMENT_CAPTURE_ENDPOINT,
  };
}

export async function rotateMomentCaptureToken(
  db: SqliteExecutor,
  env: Env,
  now = Date.now(),
): Promise<MomentCaptureRotateResponse> {
  const { raw } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const token = `sg_cap_${hex}`;
  const tokenEnc = await encryptSecret(token, env.SESSION_SECRET ?? "");
  const preview = formatCaptureTokenPreview(token);
  const next: StoredMomentCaptureConfig = {
    token_enc: tokenEnc,
    token_preview: preview,
    updated_at: now,
  };
  await saveJsonConfig(db, MOMENT_CAPTURE_KEY, raw, next, true, now);
  return {
    token,
    settings: {
      enabled: true,
      token_preview: preview,
      updated_at: toIso(now),
      endpoint_path: MOMENT_CAPTURE_ENDPOINT,
    },
  };
}

export async function disableMomentCaptureToken(
  db: SqliteExecutor,
  now = Date.now(),
): Promise<MomentCaptureSettings> {
  const { raw } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  await saveJsonConfig(db, MOMENT_CAPTURE_KEY, raw, { updated_at: now }, false, now);
  return {
    enabled: false,
    token_preview: null,
    updated_at: toIso(now),
    endpoint_path: MOMENT_CAPTURE_ENDPOINT,
  };
}

export async function verifyMomentCaptureToken(
  db: SqliteExecutor,
  env: Env,
  candidate: string | undefined,
): Promise<boolean> {
  if (!candidate || !candidate.trim()) return false;
  const { stored } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  if (!stored.token_enc) return false;
  try {
    const expected = await decryptSecret(stored.token_enc, env.SESSION_SECRET ?? "");
    return constantTimeEqual(candidate.trim(), expected);
  } catch {
    return false;
  }
}

async function readJsonConfig<T>(db: SqliteExecutor, key: string) {
  const row = await getConfigRow(db, key);
  const raw = row?.value_json ?? null;
  let stored: T;
  try {
    stored = JSON.parse(raw ?? "{}") as T;
  } catch {
    stored = {} as T;
  }
  return { raw, stored, updatedAt: row?.updated_at ?? null };
}

async function saveJsonConfig(
  db: SqliteExecutor,
  key: string,
  expectedRaw: string | null,
  value: unknown,
  encrypted: boolean,
  now: number,
) {
  const ok = await compareAndSetConfig(db, key, expectedRaw, JSON.stringify(value), encrypted, now);
  if (!ok) throw conflict("配置已更新，请刷新后重试");
}

async function updateEncryptedSecret(
  env: Env,
  previous: string | undefined,
  input: string | undefined,
): Promise<string | undefined> {
  if (input === undefined) return previous;
  return input ? encryptSecret(input, env.SESSION_SECRET ?? "") : undefined;
}

async function readSecret(env: Env, encrypted?: string, fallback?: string) {
  const value = encrypted
    ? await decryptSecret(encrypted, env.SESSION_SECRET ?? "")
    : fallback?.trim();
  return {
    value: value || undefined,
    source: (encrypted ? "ui" : value ? "env" : "none") as "ui" | "env" | "none",
    configured: Boolean(value),
    masked: value ? maskSecret(value) : null,
  };
}

async function readConnectorSecret(env: Env, encrypted?: string, fallback?: string) {
  try {
    return { ...(await readSecret(env, encrypted, fallback)), error: undefined as undefined };
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "SECRET_DECRYPT_FAILED") throw error;
    return {
      value: undefined,
      source: "ui" as const,
      configured: false,
      masked: null,
      error: "SECRET_DECRYPT_FAILED" as const,
    };
  }
}

export const OPENAI_OFFICIAL_URL = "https://api.openai.com/v1";
export const ANTHROPIC_OFFICIAL_URL = "https://api.anthropic.com";

function envProvider(env: Env): ModelProvider {
  const provider = env.LLM_PROVIDER?.trim().toLowerCase();
  if (provider === "mock" && isMockAllowed(env)) return "mock";
  if (provider === "openai_compatible") return provider;
  if (provider === "openai" || (env.LLM_BASE_URL && env.LLM_API_KEY)) return "openai";
  if (provider === "anthropic" || env.ANTHROPIC_API_KEY) return "anthropic";
  return isMockAllowed(env) ? "mock" : "anthropic";
}

export async function computeModelFingerprint(parts: {
  provider: ModelProvider;
  baseUrl: string;
  model: string;
  tierModels: { fast: string; balanced: string; deep: string };
  keyOrigin: string | undefined;
  apiKey: string | undefined;
  source: "ui" | "env" | "none";
}): Promise<string> {
  const keyHash = parts.apiKey ? await sha256Hex(parts.apiKey) : "";
  const canonical = JSON.stringify({
    v: 1,
    provider: parts.provider,
    baseUrl: parts.baseUrl,
    model: parts.model,
    tier_models: {
      fast: parts.tierModels.fast,
      balanced: parts.tierModels.balanced,
      deep: parts.tierModels.deep,
    },
    key_origin: parts.keyOrigin ?? "",
    source: parts.source,
    has_key: Boolean(parts.apiKey),
    key_hash: keyHash,
  });
  return `mf_${(await sha256Hex(canonical)).slice(0, 32)}`;
}

const computeAvailability = (params: {
  env: Env;
  provider: ModelProvider;
  configured: boolean;
  baseUrl: string;
  fingerprint: string;
  stored: StoredModelConfig;
  matchesSaved: boolean;
  now: number;
  guardState?: ModelGuardState;
}): {
  availability: ModelAvailability;
  reason?: ModelUnavailableReason;
  retry_after?: number;
} => {
  const { env, provider, configured, baseUrl, fingerprint, stored, matchesSaved, now, guardState } =
    params;
  if (provider === "mock" && isMockAllowed(env)) {
    if (guardState?.dailyExhausted) {
      return { availability: "blocked", reason: "daily_limit" };
    }
    if (guardState?.held) {
      return {
        availability: "blocked",
        reason: guardState.reason ?? "unavailable",
        ...(guardState.retryAfter !== undefined ? { retry_after: guardState.retryAfter } : {}),
      };
    }
    if (guardState?.retryAfter !== undefined && guardState.retryAfter > 0) {
      return {
        availability: "blocked",
        reason: guardState.reason ?? "rate_limited",
        retry_after: guardState.retryAfter,
      };
    }
    return { availability: "ready" };
  }
  if (!configured || !baseUrl) {
    return { availability: "unconfigured", reason: "not_configured" };
  }
  if (matchesSaved) {
    const testError =
      stored.last_error_fingerprint === fingerprint ? stored.last_error_reason : null;
    if (testError && isManualFixReason(testError)) {
      return { availability: "blocked", reason: testError };
    }
    if (guardState?.held && guardState.reason && isManualFixReason(guardState.reason)) {
      return { availability: "blocked", reason: guardState.reason };
    }
    if (guardState?.dailyExhausted) {
      return { availability: "blocked", reason: "daily_limit" };
    }
    if (guardState?.held) {
      return {
        availability: "blocked",
        reason: guardState.reason ?? "unavailable",
        ...(guardState.retryAfter !== undefined ? { retry_after: guardState.retryAfter } : {}),
      };
    }
    const testRetryAfter =
      testError && stored.last_retry_at !== undefined && stored.last_retry_at > now
        ? Math.ceil((stored.last_retry_at - now) / 1000)
        : 0;
    const guardRetryAfter = guardState?.retryAfter ?? 0;
    if (testError && testRetryAfter > 0 && testRetryAfter >= guardRetryAfter) {
      return { availability: "blocked", reason: testError, retry_after: testRetryAfter };
    }
    if (guardRetryAfter > 0) {
      return {
        availability: "blocked",
        reason: guardState?.reason ?? "rate_limited",
        retry_after: guardRetryAfter,
      };
    }
    if (stored.verified_fingerprint === fingerprint) {
      return { availability: "ready" };
    }
  }
  return { availability: "unverified" };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

const hasConfigOverride = (input: ModelConfigUpdate): boolean =>
  input.provider !== undefined ||
  input.base_url !== undefined ||
  input.model !== undefined ||
  input.api_key !== undefined ||
  (isRecord(input.tier_models) && Object.keys(input.tier_models).length > 0);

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

export async function resolveRuntimeModel(
  db: SqliteExecutor,
  env: Env,
  input: ModelConfigUpdate = {},
  persist = false,
  now = Date.now(),
  guardState?: ModelGuardState,
) {
  const mockAllowed = isMockAllowed(env);
  if (!mockAllowed && input.provider === "mock") {
    throw new ApiError(400, "MOCK_MODEL_FORBIDDEN", "当前环境不允许使用模拟模型");
  }
  const { raw, stored, updatedAt } = await readJsonConfig<StoredModelConfig>(db, MODEL_KEY);
  const computeEffective = async (
    candidate: StoredModelConfig,
    patch: ModelConfigUpdate,
    useMockFallbackAllowed: boolean,
  ) => {
    const { api_key, tier_models, thinking_level, ...fields } = patch;
    const next: StoredModelConfig = {
      ...candidate,
      ...fields,
      api_key_enc: await updateEncryptedSecret(env, candidate.api_key_enc, api_key),
      ...(tier_models !== undefined
        ? { tier_models: mergeTierModels(candidate.tier_models, tier_models) }
        : {}),
    };
    if (thinking_level !== undefined) {
      if (thinking_level === null) delete next.thinking_level;
      else next.thinking_level = thinking_level;
    }
    const fallbackProvider = envProvider(env);
    if (
      api_key === "" &&
      patch.provider === undefined &&
      patch.base_url === undefined &&
      ((candidate.provider && candidate.provider !== fallbackProvider) || candidate.base_url)
    ) {
      delete next.provider;
      delete next.base_url;
      if (patch.model === undefined) delete next.model;
      if (tier_models === undefined) delete next.tier_models;
    }
    const storedMockDisallowed =
      !useMockFallbackAllowed && candidate.provider === "mock" && patch.provider === undefined;
    const provider: ModelProvider = storedMockDisallowed
      ? fallbackProvider
      : (next.provider ?? fallbackProvider);
    if (
      patch.provider &&
      patch.provider !== "mock" &&
      patch.base_url === undefined &&
      candidate.provider &&
      candidate.provider !== "mock" &&
      (candidate.provider === "anthropic") !== (provider === "anthropic")
    ) {
      delete next.base_url;
      if (patch.model === undefined) delete next.model;
      if (tier_models === undefined) delete next.tier_models;
    }
    const anthropic = provider === "anthropic";
    const mock = useMockFallbackAllowed && provider === "mock";
    const defaultUrl = anthropic
      ? ANTHROPIC_OFFICIAL_URL
      : provider === "openai"
        ? OPENAI_OFFICIAL_URL
        : "";
    const sameFamily =
      !mock && anthropic === (fallbackProvider === "anthropic") && fallbackProvider !== "mock";
    const fallbackUrl = normalizeEndpoint((sameFamily && env.LLM_BASE_URL?.trim()) || defaultUrl);
    const baseUrl = mock ? "" : normalizeEndpoint(next.base_url || fallbackUrl);
    const fallbackKey =
      mock || storedMockDisallowed
        ? undefined
        : anthropic
          ? env.ANTHROPIC_API_KEY
          : env.LLM_API_KEY;
    const secret = storedMockDisallowed
      ? { value: undefined, source: "none" as const, configured: false, masked: null }
      : await readSecret(env, next.api_key_enc, mock ? undefined : fallbackKey);
    if (api_key !== undefined) {
      next.key_origin = api_key && baseUrl ? new URL(baseUrl).origin : undefined;
    }
    if (!mock && secret.value) {
      if (!baseUrl) throw badRequest("请填写兼容服务地址");
      const origin = next.api_key_enc
        ? next.key_origin
        : fallbackUrl && new URL(fallbackUrl).origin;
      if (origin !== new URL(baseUrl).origin) throw badRequest("更换服务地址时请重新录入密钥");
    }
    const active = !mock && Boolean(secret.value && baseUrl);
    const tm = next.tier_models;
    const modelEnv = {
      ALLOW_MOCK_LLM: useMockFallbackAllowed ? "true" : undefined,
      LLM_PROVIDER: active ? provider : mock ? "mock" : provider,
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
        : tm?.balanced || next.model || (sameFamily ? env.LLM_MODEL : undefined) || "";
    const tierModels = {
      fast: tm?.fast ?? "",
      balanced: tm?.balanced ?? "",
      deep: tm?.deep ?? "",
    };
    const effectiveKeyOrigin = next.api_key_enc
      ? next.key_origin
      : fallbackUrl
        ? new URL(fallbackUrl).origin
        : undefined;
    const fingerprint = await computeModelFingerprint({
      provider,
      baseUrl,
      model: balancedModelId,
      tierModels,
      keyOrigin: effectiveKeyOrigin,
      apiKey: secret.value,
      source: secret.source,
    });
    return {
      next,
      provider,
      baseUrl,
      secret,
      active,
      mock,
      modelEnv,
      balancedModelId,
      tierModels,
      fingerprint,
    };
  };

  const resolved = await computeEffective(stored, input, mockAllowed);
  let savedFingerprint = resolved.fingerprint;
  if (hasConfigOverride(input)) {
    try {
      const savedResolved = await computeEffective(stored, {}, mockAllowed);
      savedFingerprint = savedResolved.fingerprint;
    } catch {
      savedFingerprint = "";
    }
  }
  const matchesSaved = resolved.fingerprint === savedFingerprint;

  if (persist) {
    if (!matchesSaved) {
      delete resolved.next.verified_fingerprint;
      delete resolved.next.verified_at;
      delete resolved.next.last_error_reason;
      delete resolved.next.last_error_fingerprint;
      delete resolved.next.last_retry_at;
    }
    if (resolved.next.provider === "mock" && !mockAllowed) {
      delete resolved.next.provider;
    }
    await saveJsonConfig(
      db,
      MODEL_KEY,
      raw,
      resolved.next,
      Boolean(resolved.next.api_key_enc),
      now,
    );
  }

  const stateSource = persist ? resolved.next : stored;
  const effectiveMatchesSaved = persist ? true : matchesSaved;
  const status = computeAvailability({
    env,
    provider: resolved.provider,
    configured: resolved.secret.configured,
    baseUrl: resolved.baseUrl,
    fingerprint: resolved.fingerprint,
    stored: stateSource,
    matchesSaved: effectiveMatchesSaved,
    now,
    guardState,
  });

  const catalogMatch =
    !resolved.mock && resolved.balancedModelId
      ? lookupPiModel(
          resolved.balancedModelId,
          resolved.provider === "openai_compatible" ? undefined : resolved.provider,
        )
      : null;

  const view: ModelConfig = {
    configured: resolved.secret.configured,
    source: resolved.secret.source,
    masked_key: resolved.secret.masked,
    provider: resolved.provider,
    base_url: resolved.baseUrl,
    model: resolved.balancedModelId,
    thinking_level: resolved.next.thinking_level ?? null,
    tier_models: resolved.tierModels,
    active_capabilities: catalogMatch ? extractModelCapabilities(catalogMatch) : null,
    daily_token_budget: resolved.next.daily_token_budget ?? defaultDailyBudget(env),
    availability: status.availability,
    ...(status.reason !== undefined ? { reason: status.reason } : {}),
    ...(status.retry_after !== undefined ? { retry_after: status.retry_after } : {}),
  };

  return {
    view,
    modelEnv: resolved.modelEnv,
    provider: resolved.provider,
    baseUrl: resolved.baseUrl,
    apiKey: resolved.secret.value,
    fingerprint: resolved.fingerprint,
    matchesSaved: effectiveMatchesSaved,
    configVersion: { raw, updatedAt },
    isOfficialEndpoint:
      (resolved.provider === "anthropic" && resolved.baseUrl === ANTHROPIC_OFFICIAL_URL) ||
      (resolved.provider === "openai" && resolved.baseUrl === OPENAI_OFFICIAL_URL),
  };
}

/** The tested configuration and outage row observed before contacting the provider. */
export interface ModelVerificationObservation {
  model: Pick<
    Awaited<ReturnType<typeof resolveRuntimeModel>>,
    "fingerprint" | "matchesSaved" | "configVersion"
  >;
  outage: Awaited<ReturnType<typeof getConfigRow>>;
}

export async function recordModelVerification(
  db: SqliteDatabase,
  env: Env,
  { model, outage }: ModelVerificationObservation,
  result: ModelVerificationResult,
  now = Date.now(),
): Promise<boolean> {
  if (!model.matchesSaved) return false;

  return db.transaction(async (tx) => {
    const { raw, stored, updatedAt } = await readJsonConfig<StoredModelConfig>(tx, MODEL_KEY);
    if (raw !== model.configVersion.raw || updatedAt !== model.configVersion.updatedAt)
      return false;

    // Environment-backed settings can change without an edit to the model row.
    try {
      const current = await resolveRuntimeModel(tx, env, {}, false, now);
      if (current.fingerprint !== model.fingerprint) return false;
    } catch (error) {
      if (error instanceof ApiError) return false;
      throw error;
    }

    const next: StoredModelConfig = { ...stored };
    delete next.last_retry_at;
    if (result.ok) {
      next.verified_fingerprint = model.fingerprint;
      next.verified_at = now;
      delete next.last_error_reason;
      delete next.last_error_fingerprint;
    } else {
      const reason = result.reason ?? "unavailable";
      if (
        !isManualFixReason(reason) &&
        stored.last_error_fingerprint === model.fingerprint &&
        stored.last_error_reason &&
        isManualFixReason(stored.last_error_reason)
      ) {
        // A transient failure is not evidence that the operator fixed the prior error.
        return false;
      }
      next.last_error_reason = reason;
      next.last_error_fingerprint = model.fingerprint;
      if (isManualFixReason(reason)) {
        delete next.verified_fingerprint;
        delete next.verified_at;
      } else {
        const retryMs =
          result.retry_after === undefined ? DEFAULT_TEST_RETRY_MS : result.retry_after * 1000;
        next.last_retry_at = now + retryMs;
      }
    }
    await saveJsonConfig(tx, MODEL_KEY, raw, next, Boolean(next.api_key_enc), now);
    if (result.ok && outage) {
      await tx.run(
        `DELETE FROM app_config WHERE key = ? AND value_json = ? AND updated_at = ?`,
        MODEL_OUTAGE_STATE_KEY,
        outage.value_json,
        outage.updated_at,
      );
    }
    return true;
  });
}

export async function readModelTestRetryAt(db: SqliteExecutor): Promise<number | undefined> {
  const { stored } = await readJsonConfig<StoredModelConfig>(db, MODEL_KEY);
  return stored.last_retry_at;
}

export async function readDailyTokenBudget(db: SqliteExecutor, env: Env): Promise<number | null> {
  const { stored } = await readJsonConfig<StoredModelConfig>(db, MODEL_KEY);
  return stored.daily_token_budget ?? defaultDailyBudget(env);
}

export async function resolveSearchConfig(
  db: SqliteExecutor,
  env: Env,
  input: SearchCapabilityUpdate = {},
  persist = false,
  now = Date.now(),
): Promise<{ view: SearchCapability; apiKey: string | undefined }> {
  const { raw, stored } = await readJsonConfig<StoredSearchConfig>(db, SEARCH_KEY);
  const next: StoredSearchConfig = {
    ...stored,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    api_key_enc: await updateEncryptedSecret(env, stored.api_key_enc, input.api_key),
  };
  const secret = await readConnectorSecret(env, next.api_key_enc, env.TAVILY_API_KEY);
  const view: SearchCapability = {
    configured: secret.configured,
    source: secret.source,
    masked_key: secret.masked,
    enabled: next.enabled ?? secret.configured,
    ...(secret.error ? { error: secret.error } : {}),
  };
  if (persist) await saveJsonConfig(db, SEARCH_KEY, raw, next, Boolean(next.api_key_enc), now);
  return { view, apiKey: secret.value };
}

export interface ResolvedFeishuSecrets {
  enabled: boolean;
  appId: string;
  appSecret: string | undefined;
  verificationToken: string | undefined;
  encryptKey: string | undefined;
  allowedOpenId: string;
}

export async function resolveFeishuConfig(
  db: SqliteExecutor,
  env: Env,
  input: FeishuConfigUpdate = {},
  persist = false,
  now = Date.now(),
): Promise<{ view: FeishuConfig; secrets: ResolvedFeishuSecrets }> {
  const { raw, stored } = await readJsonConfig<StoredFeishuConfig>(db, FEISHU_KEY);
  const next: StoredFeishuConfig = {
    ...stored,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.app_id !== undefined ? { app_id: input.app_id } : {}),
    ...(input.allowed_open_id !== undefined ? { allowed_open_id: input.allowed_open_id } : {}),
    app_secret_enc: await updateEncryptedSecret(env, stored.app_secret_enc, input.app_secret),
    verification_token_enc: await updateEncryptedSecret(
      env,
      stored.verification_token_enc,
      input.verification_token,
    ),
    encrypt_key_enc: await updateEncryptedSecret(env, stored.encrypt_key_enc, input.encrypt_key),
  };
  const appId = next.app_id?.trim() || env.FEISHU_APP_ID?.trim() || "";
  const allowedOpenId = next.allowed_open_id?.trim() || env.FEISHU_ALLOWED_OPEN_ID?.trim() || "";
  const appSecret = await readConnectorSecret(env, next.app_secret_enc, env.FEISHU_APP_SECRET);
  const verificationToken = await readConnectorSecret(
    env,
    next.verification_token_enc,
    env.FEISHU_VERIFICATION_TOKEN,
  );
  const encryptKey = await readConnectorSecret(env, next.encrypt_key_enc, env.FEISHU_ENCRYPT_KEY);
  const error = appSecret.error ?? verificationToken.error ?? encryptKey.error;
  const configured = Boolean(appId && appSecret.value);
  const source: "ui" | "env" | "none" =
    next.app_id || next.app_secret_enc || next.verification_token_enc
      ? "ui"
      : configured
        ? "env"
        : "none";
  const view: FeishuConfig = {
    configured,
    source,
    enabled: next.enabled ?? configured,
    app_id: appId,
    masked_app_secret: appSecret.masked,
    masked_verification_token: verificationToken.masked,
    masked_encrypt_key: encryptKey.masked,
    allowed_open_id: allowedOpenId,
    webhook_path: "/api/channels/feishu/webhook",
    ...(error ? { error } : {}),
  };
  if (persist) {
    await saveJsonConfig(
      db,
      FEISHU_KEY,
      raw,
      next,
      Boolean(next.app_secret_enc || next.verification_token_enc || next.encrypt_key_enc),
      now,
    );
  }
  return {
    view,
    secrets: {
      enabled: view.enabled,
      appId,
      appSecret: appSecret.value,
      verificationToken: verificationToken.value,
      encryptKey: encryptKey.value,
      allowedOpenId,
    },
  };
}
