import type {
  DiscoveredModel,
  ModelDiscoverRequest,
  ModelDiscoverResponse,
  ModelProvider,
} from "@shiguang/shared";
import {
  extractModelCapabilities,
  listCatalogModelsForProvider,
  lookupPiModel,
  recommendTierForModel,
} from "../agent/model-catalog";
import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { resolveRuntimeModel } from "./runtime-config";

const DISCOVERY_TIMEOUT_MS = 10_000;

const NON_CHAT_ID_PATTERN =
  /(?:^|[/:._-])(?:text-embedding|embedding|embed|rerank|bge|whisper|tts|asr|stt|speech|music|audio-only|hailuo|sora|veo|kling|runway|seedance|flux|imagen|midjourney|ideogram|stable-diffusion|sdxl|dall-e|moderation|omni-moderation|babbage|davinci|realtime|transcribe|image-generation|gpt-image)(?:[-:/._]|$|\d)|-audio-/i;

const isObviousNonChatModel = (id: string): boolean => NON_CHAT_ID_PATTERN.test(id);

const modelsEndpointUrl = (provider: ModelProvider, baseUrl: string): string => {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (provider === "anthropic") {
    return /\/v1$/i.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1/models`;
  }
  return `${trimmed}/models`;
};

const enrichModel = (
  id: string,
  displayName: string | undefined,
  provider: ModelProvider,
): DiscoveredModel => {
  const catalog = lookupPiModel(id, provider === "openai_compatible" ? undefined : provider);
  if (catalog) {
    return {
      id,
      name: catalog.name || displayName || id,
      provider: catalog.provider,
      catalog_match: true,
      recommended_tier: recommendTierForModel(catalog),
      capabilities: extractModelCapabilities(catalog),
    };
  }
  return {
    id,
    name: displayName?.trim() || id,
    provider,
    catalog_match: false,
    recommended_tier: null,
    capabilities: null,
  };
};

const catalogFallbackModels = (provider: ModelProvider): DiscoveredModel[] =>
  listCatalogModelsForProvider(provider).map((model) => ({
    id: model.id,
    name: model.name || model.id,
    provider: model.provider,
    catalog_match: true,
    recommended_tier: recommendTierForModel(model),
    capabilities: extractModelCapabilities(model),
  }));

interface RawModelEntry {
  id?: unknown;
  display_name?: unknown;
  name?: unknown;
}

const extractRawModels = (payload: unknown): RawModelEntry[] => {
  if (Array.isArray(payload)) return payload as RawModelEntry[];
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data as RawModelEntry[];
  if (Array.isArray(obj.models)) return obj.models as RawModelEntry[];
  return [];
};

export async function discoverModels(
  db: SqliteExecutor,
  env: Env,
  input: ModelDiscoverRequest = {},
): Promise<ModelDiscoverResponse> {
  let resolved: Awaited<ReturnType<typeof resolveRuntimeModel>>;
  try {
    resolved = await resolveRuntimeModel(db, env, input);
  } catch (error) {
    return {
      ok: false,
      source: "endpoint",
      models: [],
      error: error instanceof Error ? error.message : "模型配置无效",
    };
  }

  const { provider, baseUrl, apiKey, isOfficialEndpoint } = resolved;
  if (provider === "mock") {
    return { ok: true, source: "mock", models: [] };
  }
  if (!apiKey) {
    return { ok: false, source: "endpoint", models: [], error: "请配置模型密钥" };
  }
  if (!baseUrl) {
    return { ok: false, source: "endpoint", models: [], error: "请填写模型服务地址" };
  }

  const url = modelsEndpointUrl(provider, baseUrl);
  const headers: Record<string, string> =
    provider === "anthropic"
      ? {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          accept: "application/json",
        }
      : {
          authorization: `Bearer ${apiKey}`,
          accept: "application/json",
        };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      source: "endpoint",
      models: [],
      error: error instanceof Error ? error.message : "无法连接到模型服务",
    };
  }

  if (response.status >= 300 && response.status < 400) {
    return {
      ok: false,
      source: "endpoint",
      models: [],
      error: "模型列表接口发生重定向，已拒绝请求",
    };
  }

  if (response.status === 404 && isOfficialEndpoint) {
    return {
      ok: true,
      source: "catalog",
      models: catalogFallbackModels(provider),
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      source: "endpoint",
      models: [],
      error: `模型服务返回 ${response.status}`,
    };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      source: "endpoint",
      models: [],
      error: "模型列表响应格式无效",
    };
  }

  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const item of extractRawModels(payload)) {
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const catalog = lookupPiModel(id, provider === "openai_compatible" ? undefined : provider);
    if (!catalog && isObviousNonChatModel(id)) {
      continue;
    }

    const displayName =
      typeof item.display_name === "string"
        ? item.display_name
        : typeof item.name === "string"
          ? item.name
          : undefined;
    models.push(enrichModel(id, displayName, provider));
  }

  models.sort((a, b) => {
    if (a.catalog_match !== b.catalog_match) return a.catalog_match ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  return { ok: true, source: "endpoint", models };
}
