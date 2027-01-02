import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { GROQ_MODELS } from "@earendil-works/pi-ai/providers/groq.models";
import { MINIMAX_CN_MODELS } from "@earendil-works/pi-ai/providers/minimax-cn.models";
import { MINIMAX_MODELS } from "@earendil-works/pi-ai/providers/minimax.models";
import { MISTRAL_MODELS } from "@earendil-works/pi-ai/providers/mistral.models";
import { MOONSHOTAI_CN_MODELS } from "@earendil-works/pi-ai/providers/moonshotai-cn.models";
import { MOONSHOTAI_MODELS } from "@earendil-works/pi-ai/providers/moonshotai.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { QWEN_TOKEN_PLAN_CN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan-cn.models";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { ZAI_CODING_CN_MODELS } from "@earendil-works/pi-ai/providers/zai-coding-cn.models";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import type { ModelCapabilities, ModelProvider, ModelTier } from "@shiguang/shared";

type CatalogMap = Record<string, Model<Api>>;

/**
 * Core 14 @earendil-works/pi-ai static chat catalogs (~103.5 KB raw, zero SDK deps).
 * Avoids importing models.generated.js (~1 MB) inside Cloudflare Workers.
 */
const CORE_CATALOGS: ReadonlyArray<readonly [string, CatalogMap]> = [
  ["anthropic", ANTHROPIC_MODELS as unknown as CatalogMap],
  ["openai", OPENAI_MODELS as unknown as CatalogMap],
  ["deepseek", DEEPSEEK_MODELS as unknown as CatalogMap],
  ["google", GOOGLE_MODELS as unknown as CatalogMap],
  ["moonshotai", MOONSHOTAI_MODELS as unknown as CatalogMap],
  ["moonshotai-cn", MOONSHOTAI_CN_MODELS as unknown as CatalogMap],
  ["minimax", MINIMAX_MODELS as unknown as CatalogMap],
  ["minimax-cn", MINIMAX_CN_MODELS as unknown as CatalogMap],
  ["qwen-token-plan-cn", QWEN_TOKEN_PLAN_CN_MODELS as unknown as CatalogMap],
  ["zai", ZAI_MODELS as unknown as CatalogMap],
  ["zai-coding-cn", ZAI_CODING_CN_MODELS as unknown as CatalogMap],
  ["xai", XAI_MODELS as unknown as CatalogMap],
  ["mistral", MISTRAL_MODELS as unknown as CatalogMap],
  ["groq", GROQ_MODELS as unknown as CatalogMap],
];

const CATALOG_BY_PROVIDER = new Map<string, CatalogMap>(CORE_CATALOGS);

const LOWERCASE_INDEX = new Map<string, Model<Api>>();
const EXACT_INDEX = new Map<string, Model<Api>>();

for (const [, catalog] of CORE_CATALOGS) {
  for (const model of Object.values(catalog)) {
    if (!EXACT_INDEX.has(model.id)) EXACT_INDEX.set(model.id, model);
    const lower = model.id.toLowerCase();
    if (!LOWERCASE_INDEX.has(lower)) LOWERCASE_INDEX.set(lower, model);
  }
}

const FAST_ID_PATTERN =
  /(?:^|[-_/.])(?:haiku|mini|nano|flash|lite|small|instant|highspeed|air)(?:$|[-_/.])/i;
const DEEP_ID_PATTERN =
  /(?:^|[-_/.])(?:opus|pro|astra|fable|cyber|ultra|max)(?:$|[-_/.])|^o[134](?:-pro)?$/i;

const lookupExactOrLower = (id: string, providerHint?: string | null): Model<Api> | null => {
  if (providerHint) {
    const preferred = CATALOG_BY_PROVIDER.get(providerHint);
    if (preferred) {
      const hit = preferred[id];
      if (hit) return hit;
      const lowerId = id.toLowerCase();
      for (const model of Object.values(preferred)) {
        if (model.id.toLowerCase() === lowerId) return model;
      }
    }
  }
  return EXACT_INDEX.get(id) ?? LOWERCASE_INDEX.get(id.toLowerCase()) ?? null;
};

/**
 * Resolves a model ID against the bundled core pi-ai catalogs.
 * Supports relay-prefixed IDs such as `anthropic/claude-sonnet-5-5` or `deepseek/deepseek-v4-pro`.
 */
export const lookupPiModel = (id: string, providerHint?: string | null): Model<Api> | null => {
  const trimmed = id.trim();
  if (!trimmed) return null;
  const direct = lookupExactOrLower(trimmed, providerHint);
  if (direct) return direct;

  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const prefix = trimmed.slice(0, slash).toLowerCase();
    const rest = trimmed.slice(slash + 1);
    const byPrefix = lookupExactOrLower(
      rest,
      CATALOG_BY_PROVIDER.has(prefix) ? prefix : providerHint,
    );
    if (byPrefix) return byPrefix;
  }
  return null;
};

export const extractModelCapabilities = (model: Model<Api>): ModelCapabilities => ({
  reasoning: Boolean(model.reasoning),
  vision: model.input.includes("image"),
  context_window: model.contextWindow,
  max_tokens: model.maxTokens,
  thinking_levels: getSupportedThinkingLevels(model),
  cost_input_per_m: model.cost.input,
  cost_output_per_m: model.cost.output,
});

export const recommendTierForModel = (
  model: Pick<Model<Api>, "id" | "reasoning" | "cost">,
): ModelTier => {
  if (FAST_ID_PATTERN.test(model.id)) return "fast";
  if (DEEP_ID_PATTERN.test(model.id)) return "deep";
  if (model.cost.output > 0 && model.cost.output <= 3) return "fast";
  if (model.cost.output >= 18) return "deep";
  return "balanced";
};

export const modelSupportsTemperature = (model: Pick<Model<Api>, "compat">): boolean => {
  const compat = model.compat as { supportsTemperature?: boolean } | undefined;
  return compat?.supportsTemperature !== false;
};

export const listCatalogModelsForProvider = (provider: ModelProvider): Model<Api>[] => {
  if (provider === "anthropic") return Object.values(ANTHROPIC_MODELS) as unknown as Model<Api>[];
  if (provider === "openai") return Object.values(OPENAI_MODELS) as unknown as Model<Api>[];
  return [];
};

const pickModelId = (
  catalog: CatalogMap,
  preferred: readonly string[],
  tier: ModelTier,
  fallback: string,
): string => {
  for (const id of preferred) {
    if (catalog[id]) return id;
  }
  const byTier = Object.values(catalog).find((m) => recommendTierForModel(m) === tier);
  return byTier?.id ?? fallback;
};

const ANTHROPIC_DEFAULTS: Record<ModelTier, string> = {
  fast: pickModelId(
    ANTHROPIC_MODELS as unknown as CatalogMap,
    ["claude-haiku-4-5", "claude-haiku-5-5", "claude-haiku-4-5-20251001"],
    "fast",
    "claude-haiku-4-5",
  ),
  balanced: pickModelId(
    ANTHROPIC_MODELS as unknown as CatalogMap,
    ["claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6"],
    "balanced",
    "claude-sonnet-5-5",
  ),
  deep: pickModelId(
    ANTHROPIC_MODELS as unknown as CatalogMap,
    ["claude-opus-5", "claude-opus-5-5", "claude-opus-4-7", "claude-opus-4-6"],
    "deep",
    "claude-opus-5",
  ),
};

const OPENAI_DEFAULTS: Record<ModelTier, string> = {
  fast: pickModelId(
    OPENAI_MODELS as unknown as CatalogMap,
    ["gpt-4.1-mini", "gpt-5-mini", "gpt-5.4-mini", "gpt-4o-mini"],
    "fast",
    "gpt-4.1-mini",
  ),
  balanced: pickModelId(
    OPENAI_MODELS as unknown as CatalogMap,
    ["gpt-5.4", "gpt-4.1", "gpt-5.1", "gpt-4o"],
    "balanced",
    "gpt-4.1",
  ),
  deep: pickModelId(
    OPENAI_MODELS as unknown as CatalogMap,
    ["gpt-5.4-pro", "o3", "gpt-5-pro", "gpt-5"],
    "deep",
    "gpt-5.4-pro",
  ),
};

export const defaultModelsForProvider = (provider: ModelProvider): Record<ModelTier, string> => {
  switch (provider) {
    case "anthropic":
      return { ...ANTHROPIC_DEFAULTS };
    case "openai":
      return { ...OPENAI_DEFAULTS };
    case "openai_compatible":
      return { fast: "gpt-4.1-mini", balanced: "gpt-4.1-mini", deep: "gpt-4.1-mini" };
    case "mock":
      return { fast: "mock-1", balanced: "mock-1", deep: "mock-1" };
  }
};

export const modelNameFor = (
  tier: ModelTier,
  env: {
    LLM_MODEL?: string;
    AGENT_MODEL?: string;
    LLM_MODEL_FAST?: string;
    LLM_MODEL_BALANCED?: string;
    LLM_MODEL_DEEP?: string;
  },
): string => {
  const configured = env.LLM_MODEL?.trim();
  const agent = env.AGENT_MODEL?.trim();
  const defaults = defaultModelsForProvider("anthropic");
  switch (tier) {
    case "fast":
      return env.LLM_MODEL_FAST?.trim() || configured || agent || defaults.fast;
    case "balanced":
      return env.LLM_MODEL_BALANCED?.trim() || configured || agent || defaults.balanced;
    case "deep":
      return env.LLM_MODEL_DEEP?.trim() || agent || configured || defaults.deep;
  }
};
