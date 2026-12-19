import type {
  ConnectorsConfig,
  ConnectorsConfigUpdate,
  ModelConfig,
  ModelConfigUpdate,
  ModelProvider,
} from "@shiguang/shared";
import { resolveModelRef } from "../agent/pi-providers";
import { getRegistry } from "../durable/household-registry";
import type { Env } from "../env";
import { ApiError, badRequest, conflict } from "../lib/errors";
import { decryptSecret, encryptSecret, maskSecret } from "../lib/secrets";

type StoredKey = { api_key_enc?: string };
type StoredModel = Omit<ModelConfigUpdate, "api_key"> & StoredKey & { key_origin?: string };
type StoredConnector = StoredKey & { enabled?: boolean };
export interface HouseholdConfig {
  model_config: StoredModel;
  connectors_config: {
    email?: StoredConnector & { from_email?: string };
    search?: StoredConnector;
  };
}

async function read<K extends keyof HouseholdConfig>(env: Env, key: K) {
  const raw = env.HOUSEHOLD_REGISTRY ? await getRegistry(env).readConfig(key) : null;
  return { raw, stored: JSON.parse(raw ?? "{}") as HouseholdConfig[K] };
}

async function save(
  env: Env,
  key: keyof HouseholdConfig,
  raw: string | null,
  value: HouseholdConfig[keyof HouseholdConfig],
) {
  if (!(await getRegistry(env).writeConfig(key, raw, value)))
    throw conflict("配置已更新，请刷新后重试");
}

async function updatedKey(env: Env, previous: string | undefined, input: string | undefined) {
  if (input === undefined) return previous;
  return input ? encryptSecret(input, env.SESSION_SECRET ?? "") : undefined;
}

async function credentials(env: Env, encrypted?: string, fallback?: string) {
  const key = encrypted
    ? await decryptSecret(encrypted, env.SESSION_SECRET ?? "")
    : fallback?.trim();
  const status: Pick<ModelConfig, "source" | "configured" | "masked_key"> = {
    source: encrypted ? "ui" : key ? "env" : "none",
    configured: Boolean(key),
    masked_key: key ? maskSecret(key) : null,
  };
  return { key, status };
}

// After session-secret rotation each connector can be repaired independently.
async function connectorCredentials(env: Env, encrypted?: string, fallback?: string) {
  try {
    return await credentials(env, encrypted, fallback);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "SECRET_DECRYPT_FAILED") throw error;
    return {
      key: undefined,
      status: {
        source: "ui",
        configured: false,
        masked_key: null,
        error: "SECRET_DECRYPT_FAILED",
      } as const,
    };
  }
}

const openAiUrl = "https://api.openai.com/v1";
const anthropicUrl = "https://api.anthropic.com";

function envProvider(env: Env): ModelProvider {
  const provider = env.LLM_PROVIDER?.trim().toLowerCase();
  if (provider === "mock") return "mock";
  if (provider === "openai_compatible") return provider;
  if (provider === "openai" || (env.LLM_BASE_URL && env.LLM_API_KEY)) return "openai";
  if (provider === "anthropic" || env.ANTHROPIC_API_KEY) return "anthropic";
  return "mock";
}

function defaultBudget(env: Env) {
  const value = Number(env.DAILY_TOKEN_BUDGET);
  return env.DAILY_TOKEN_BUDGET?.trim() && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function householdBudget(env: Env) {
  const { stored } = await read(env, "model_config");
  return stored.daily_token_budget ?? defaultBudget(env);
}

function endpoint(value: string) {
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
  )
    throw badRequest("模型服务地址无效");
  return url.toString().replace(/\/+$/, "");
}

export async function runtimeModel(env: Env, input: ModelConfigUpdate = {}, persist = false) {
  const { raw, stored } = await read(env, "model_config");
  const { api_key, ...fields } = input;
  const next: StoredModel = {
    ...stored,
    ...fields,
    api_key_enc: await updatedKey(env, stored.api_key_enc, api_key),
  };
  const fallbackProvider = envProvider(env);
  // Clearing just the key must never send the environment credential to a
  // previously configured gateway. Restore the matching environment endpoint.
  if (
    api_key === "" &&
    input.provider === undefined &&
    input.base_url === undefined &&
    ((stored.provider && stored.provider !== fallbackProvider) || stored.base_url)
  ) {
    delete next.provider;
    delete next.base_url;
    if (input.model === undefined) delete next.model;
  }
  const provider = next.provider ?? fallbackProvider;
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
  }
  const anthropic = provider === "anthropic";
  const mock = provider === "mock";
  const defaultUrl = anthropic ? anthropicUrl : provider === "openai" ? openAiUrl : "";
  const sameFamily =
    !mock && anthropic === (fallbackProvider === "anthropic") && fallbackProvider !== "mock";
  const fallbackUrl = endpoint((sameFamily && env.LLM_BASE_URL?.trim()) || defaultUrl);
  const baseUrl = mock ? "" : endpoint(next.base_url || fallbackUrl);
  const fallbackKey = anthropic ? env.ANTHROPIC_API_KEY : env.LLM_API_KEY;
  const { key, status } = await credentials(env, next.api_key_enc, mock ? undefined : fallbackKey);
  if (api_key !== undefined)
    next.key_origin = api_key && baseUrl ? new URL(baseUrl).origin : undefined;
  if (!mock && key) {
    if (!baseUrl) throw badRequest("请填写兼容服务地址");
    const origin = next.api_key_enc ? next.key_origin : fallbackUrl && new URL(fallbackUrl).origin;
    if (origin !== new URL(baseUrl).origin) throw badRequest("更换服务地址时请重新录入密钥");
  }
  const active = !mock && Boolean(key && baseUrl);
  const modelEnv = {
    LLM_PROVIDER: active ? provider : "mock",
    LLM_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: active && anthropic ? key : undefined,
    LLM_API_KEY: active && !anthropic ? key : undefined,
    AGENT_MODEL: !next.model && (anthropic || sameFamily) ? env.AGENT_MODEL : undefined,
    LLM_MODEL: next.model || (sameFamily ? env.LLM_MODEL : undefined),
    LLM_MODEL_FAST: next.model || (sameFamily ? env.LLM_MODEL_FAST : undefined),
    LLM_MODEL_BALANCED: next.model || (sameFamily ? env.LLM_MODEL_BALANCED : undefined),
    LLM_MODEL_DEEP: next.model || (sameFamily ? env.LLM_MODEL_DEEP : undefined),
  };
  const view: ModelConfig = {
    ...status,
    provider,
    base_url: baseUrl,
    model:
      mock || active
        ? resolveModelRef(modelEnv, "balanced").modelId
        : next.model || env.LLM_MODEL || "",
    daily_token_budget: next.daily_token_budget ?? defaultBudget(env),
  };
  if (persist) await save(env, "model_config", raw, next);
  return { view, modelEnv };
}

export async function runtimeConnectors(
  env: Env,
  input: ConnectorsConfigUpdate = {},
  persist = false,
) {
  const { raw, stored } = await read(env, "connectors_config");
  const { api_key: emailKey, ...emailFields } = input.email ?? {};
  const { api_key: searchKey, ...searchFields } = input.search ?? {};
  const email = {
    ...stored.email,
    ...emailFields,
    api_key_enc: await updatedKey(env, stored.email?.api_key_enc, emailKey),
  };
  const search = {
    ...stored.search,
    ...searchFields,
    api_key_enc: await updatedKey(env, stored.search?.api_key_enc, searchKey),
  };
  const resend = await connectorCredentials(env, email.api_key_enc, env.RESEND_API_KEY);
  const tavily = await connectorCredentials(env, search.api_key_enc, env.TAVILY_API_KEY);
  const from = email.from_email || env.EMAIL_FROM || "ShiGuang <hello@example.com>";
  const view: ConnectorsConfig = {
    email: {
      ...resend.status,
      enabled: email.enabled ?? resend.status.configured,
      from_email: from.match(/<([^<>]+)>/)?.[1] ?? from,
    },
    search: { ...tavily.status, enabled: search.enabled ?? tavily.status.configured },
  };
  if (persist) await save(env, "connectors_config", raw, { email, search });
  return {
    view,
    from,
    emailKey: resend.key,
    searchKey: tavily.key,
    emailDisabled: email.enabled === false,
  };
}
