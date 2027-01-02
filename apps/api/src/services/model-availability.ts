import type { SqliteExecutor } from "../durable/sqlite";
import { localDayRange } from "../lib/time";

export interface ModelAvailabilityStore {
  getSetting(db: SqliteExecutor, key: string): Promise<string | null>;
  tokensInRange(db: SqliteExecutor, from: number, until: number): Promise<number>;
}

// 组合根绑定无状态仓储函数；测试亦可经显式 store 参数注入，避免全局状态耦合。
let boundStore: Readonly<ModelAvailabilityStore> | undefined;
export function bindModelAvailabilityStore(port: ModelAvailabilityStore) {
  if (boundStore) throw new Error("模型可用性存储已绑定");
  boundStore = Object.freeze({ ...port });
}

function availabilityStore(override?: ModelAvailabilityStore): Readonly<ModelAvailabilityStore> {
  const store = override ?? boundStore;
  if (!store) throw new Error("模型可用性存储尚未绑定");
  return store;
}

export const modelFailureMessages = {
  not_configured: "请配置模型密钥和服务地址",
  auth_failed: "模型认证失败，请核对密钥、端点与权限",
  invalid_model: "模型不可用，请核对模型与端点",
  insufficient_balance: "模型服务商余额不足",
  daily_limit: "今天的模型用量已到上限",
  rate_limited: "模型请求过于频繁，请稍后重试",
  unavailable: "模型服务暂时不可用",
} as const;

export type ModelFailureReason = keyof typeof modelFailureMessages;

export interface ModelFailure {
  reason: ModelFailureReason;
  /** Seconds, like the HTTP Retry-After delay. */
  retry_after?: number;
}

export function isModelFailureReason(value: unknown): value is ModelFailureReason {
  return typeof value === "string" && Object.hasOwn(modelFailureMessages, value);
}

function retryDelay(header: string | null, now: number) {
  if (!header?.trim()) return;
  const value = header.trim();
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : /GMT$/i.test(value)
      ? Math.ceil((Date.parse(value) - now) / 1000)
      : NaN;
  if (Number.isSafeInteger(seconds) && seconds >= 0) return seconds;
}

export function classifyModelFailure(
  status: number,
  body: unknown,
  retryAfter: string | null = null,
  now = Date.now(),
): ModelFailure {
  const payload = body && typeof body === "object" && "error" in body ? body.error : body;
  const error = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const code = [error.code, error.type]
    .filter((s) => typeof s === "string")
    .join(" ")
    .toLowerCase();
  const message = typeof error.message === "string" ? error.message : "";
  // A quota refusal and a temporary throttle can both be HTTP 429.
  if (
    /insufficient_(quota|funds|balance|credits?)|billing|credit_balance|quota_exceeded|payment_required/.test(
      code,
    )
  )
    return { reason: "insufficient_balance" };
  if (
    /invalid_(api_?key|token)|authentication|permission_denied|permission_error|unauthorized/.test(
      code,
    )
  )
    return { reason: "auth_failed" };
  if (
    /model_not_found|invalid_model|unknown_model|unsupported_model|model_not_available/.test(code)
  )
    return { reason: "invalid_model" };
  const limited = /rate_limit|too_many_requests|throttl/.test(code);
  if (!limited) {
    if (status === 401 || status === 403) return { reason: "auth_failed" };
    if (
      status === 402 ||
      /credit balance|insufficient (funds|balance|credits?)|exceeded your current quota|余额不足|额度不足/i.test(
        message,
      )
    )
      return { reason: "insufficient_balance" };
    if (status === 404 || /model (?:is )?(?:not found|invalid|does not exist)/i.test(message))
      return { reason: "invalid_model" };
  }
  const retry =
    retryDelay(retryAfter, now) ??
    retryDelay(
      typeof error.retry_after === "number" || typeof error.retry_after === "string"
        ? String(error.retry_after)
        : null,
      now,
    );
  return {
    reason: limited || (!code && status === 429) ? "rate_limited" : "unavailable",
    ...(retry !== undefined ? { retry_after: retry } : {}),
  };
}

// Only copy known codes and numeric delays across the provider boundary.
export function modelFailureFrom(error: unknown): ModelFailure {
  if (!error || typeof error !== "object") return { reason: "unavailable" };
  const detail = error as {
    reason?: unknown;
    retry_after?: unknown;
    errorMessage?: unknown;
    message?: unknown;
  };
  const marker = detail.reason ?? detail.errorMessage ?? detail.message;
  const reason = isModelFailureReason(marker)
    ? marker
    : marker === "rate limit"
      ? "rate_limited"
      : marker === "billing"
        ? "insufficient_balance"
        : "unavailable";
  const retry = detail.retry_after;
  return typeof retry === "number" && Number.isSafeInteger(retry) && retry >= 0
    ? { reason, retry_after: retry }
    : { reason };
}

export type ModelAvailability = "unconfigured" | "unverified" | "ready" | "blocked";
export interface ModelStatus extends Partial<ModelFailure> {
  availability: ModelAvailability;
}

// Server-only. A new verification also invalidates a circuit opened before repair.
export interface ModelVerification {
  fingerprint: string;
  id: string;
  verifiedAt?: number;
  failure?: ModelFailure;
  retryAt?: number;
}

export async function modelFingerprint(
  provider: string,
  baseUrl: string,
  key: string,
  models: readonly string[],
  thinking: string | undefined,
) {
  const input = JSON.stringify([provider, baseUrl, key, models, thinking]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function getModelStatus(
  fingerprint: string | undefined,
  verification: ModelVerification | undefined,
  now: number,
): ModelStatus {
  if (!fingerprint) return { availability: "unconfigured", reason: "not_configured" };
  if (!verification || verification.fingerprint !== fingerprint)
    return { availability: "unverified" };
  if (!verification.failure) return { availability: "ready" };
  const retry =
    verification.retryAt === undefined ? undefined : Math.ceil((verification.retryAt - now) / 1000);
  return {
    availability: "blocked",
    reason: modelFailureFrom(verification.failure).reason,
    ...(retry !== undefined && retry > 0 ? { retry_after: retry } : {}),
  };
}

interface Outage {
  scope?: string;
  reason?: ModelFailureReason;
  failures: number;
  since?: number;
  nextProbe?: number;
  retryAfter?: number;
}

export const MODEL_OUTAGE_KEY = "model_outage_state";

export const readModelOutage = async (
  db: SqliteExecutor,
  scope?: string,
  store?: ModelAvailabilityStore,
): Promise<Outage> => {
  const raw = await availabilityStore(store).getSetting(db, MODEL_OUTAGE_KEY);
  if (!raw) return { scope, failures: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<Outage>;
    if (scope !== parsed.scope) return { scope, failures: 0 };
    return {
      scope,
      ...(isModelFailureReason(parsed.reason) ? { reason: parsed.reason } : {}),
      failures:
        typeof parsed.failures === "number" && Number.isFinite(parsed.failures)
          ? Math.max(0, Math.floor(parsed.failures))
          : 0,
      ...(typeof parsed.since === "number" ? { since: parsed.since } : {}),
      ...(typeof parsed.nextProbe === "number" ? { nextProbe: parsed.nextProbe } : {}),
      ...(typeof parsed.retryAfter === "number" ? { retryAfter: parsed.retryAfter } : {}),
    };
  } catch {
    return { scope, failures: 0 };
  }
};

export function needsModelRepair(status: ModelStatus) {
  return (
    status.availability === "unconfigured" ||
    status.availability === "unverified" ||
    status.reason === "not_configured" ||
    status.reason === "auth_failed" ||
    status.reason === "invalid_model" ||
    status.reason === "insufficient_balance"
  );
}

export function outageSnapshot(
  state: Outage,
  now: number,
): { status: ModelStatus; retryAt: number | null } | undefined {
  if (state.since === undefined && !(state.retryAfter && state.retryAfter > now)) return;
  const until = state.nextProbe ?? state.retryAfter;
  const retryAt = until && until > now ? until : null;
  return {
    status: {
      availability: "blocked",
      reason: state.reason ?? "unavailable",
      ...(retryAt !== null ? { retry_after: Math.ceil((retryAt - now) / 1000) } : {}),
    },
    retryAt,
  };
}

export function outageStatus(state: Outage, now: number): ModelStatus | undefined {
  return outageSnapshot(state, now)?.status;
}

export async function evaluateModelLimits(
  db: SqliteExecutor,
  status: ModelStatus,
  verificationId: string | undefined,
  verificationRetryAt: number | undefined,
  budget: number | null,
  timezone: string,
  now: number,
  store?: ModelAvailabilityStore,
): Promise<{ status: ModelStatus; retryAt: number | null }> {
  const baseRetryAt =
    status.availability === "blocked" &&
    verificationRetryAt !== undefined &&
    verificationRetryAt > now
      ? verificationRetryAt
      : null;
  if (status.availability !== "ready") return { status, retryAt: baseRetryAt };
  const resolvedStore = availabilityStore(store);
  const outage = outageSnapshot(await readModelOutage(db, verificationId, resolvedStore), now);
  if (outage && needsModelRepair(outage.status)) return outage;
  if (budget !== null) {
    const [start, end] = localDayRange(timezone, now);
    if ((await resolvedStore.tokensInRange(db, start, end)) >= budget)
      return {
        status: {
          availability: "blocked",
          reason: "daily_limit",
          retry_after: Math.ceil((end - now) / 1000),
        },
        retryAt: end,
      };
  }
  return outage ?? { status, retryAt: null };
}

export async function applyModelLimits(
  db: SqliteExecutor,
  status: ModelStatus,
  verificationId: string | undefined,
  budget: number | null,
  timezone: string,
  now: number,
  store?: ModelAvailabilityStore,
): Promise<ModelStatus> {
  return (
    await evaluateModelLimits(db, status, verificationId, undefined, budget, timezone, now, store)
  ).status;
}
