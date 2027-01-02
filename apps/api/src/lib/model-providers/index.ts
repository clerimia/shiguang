import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { createModels, type Models, type MutableModels } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { ModelTier, ThinkingLevel } from "@shiguang/shared";
import type { Env } from "../../env";
import type { ModelStatus } from "../../services/model-availability";
import { defaultModelsForProvider, lookupPiModel, modelNameFor } from "../model-catalog";
import {
  ANTHROPIC_LIGHT_PROVIDER_ID,
  buildAnthropicThinkingParams,
  createLightweightAnthropicProvider,
} from "./anthropic-provider";
import { createMockPiProvider, MOCK_MODEL_ID, MOCK_PROVIDER_ID } from "./mock-provider";
import {
  buildOpenAiReasoningEffort,
  createLightweightOpenAiProvider,
  OPENAI_LIGHT_PROVIDER_ID,
} from "./openai-provider";
import {
  emitStreamError,
  emptyUsage,
  isMockEnv,
  ModelError,
  rejectPayload,
  requireModelReady,
  resolveEffectiveThinkingLevel,
} from "./shared";

export {
  ANTHROPIC_LIGHT_PROVIDER_ID,
  buildAnthropicThinkingParams,
  buildOpenAiReasoningEffort,
  createLightweightAnthropicProvider,
  createLightweightOpenAiProvider,
  createMockPiProvider,
  emptyUsage,
  isMockEnv,
  MOCK_MODEL_ID,
  MOCK_PROVIDER_ID,
  ModelError,
  OPENAI_LIGHT_PROVIDER_ID,
  rejectPayload,
  requireModelReady,
  resolveEffectiveThinkingLevel,
};

export const resolveModelRef = (
  env: Pick<
    Env,
    | "APP_ENV"
    | "LLM_PROVIDER"
    | "LLM_BASE_URL"
    | "LLM_API_KEY"
    | "ANTHROPIC_API_KEY"
    | "LLM_MODEL"
    | "AGENT_MODEL"
    | "LLM_MODEL_FAST"
    | "LLM_MODEL_BALANCED"
    | "LLM_MODEL_DEEP"
  >,
  tier: ModelTier,
): ModelRef => {
  if (isMockEnv(env)) {
    return { provider: MOCK_PROVIDER_ID, modelId: MOCK_MODEL_ID };
  }
  const provider = env.LLM_PROVIDER?.trim().toLowerCase();
  if (provider === "mock") throw new ModelError("not_configured");
  if (
    provider === "openai" ||
    provider === "openai_compatible" ||
    (!provider && env.LLM_API_KEY?.trim())
  ) {
    if (!env.LLM_API_KEY?.trim() || (provider === "openai_compatible" && !env.LLM_BASE_URL?.trim()))
      throw new ModelError("not_configured");
    const tierModel =
      tier === "fast"
        ? env.LLM_MODEL_FAST?.trim()
        : tier === "balanced"
          ? env.LLM_MODEL_BALANCED?.trim()
          : env.LLM_MODEL_DEEP?.trim();
    return {
      provider: OPENAI_LIGHT_PROVIDER_ID,
      modelId:
        tierModel ||
        env.LLM_MODEL?.trim() ||
        env.AGENT_MODEL?.trim() ||
        defaultModelsForProvider("openai")[tier],
    };
  }
  if (!env.ANTHROPIC_API_KEY?.trim()) throw new ModelError("not_configured");
  return {
    provider: ANTHROPIC_LIGHT_PROVIDER_ID,
    modelId: modelNameFor(tier, env),
  };
};

/**
 * Builds a Workers-safe `MutableModels` registry with explicit `authContext`
 * so `pi-ai` never touches `process.env` or `node:fs`.
 */
export const createShiguangModels = (
  envMap: {
    APP_ENV?: Env["APP_ENV"];
    LLM_PROVIDER?: string;
    ANTHROPIC_API_KEY?: string;
    LLM_API_KEY?: string;
    LLM_BASE_URL?: string;
    LLM_MODEL?: string;
    AGENT_MODEL?: string;
    LLM_MODEL_FAST?: string;
    LLM_MODEL_BALANCED?: string;
    LLM_MODEL_DEEP?: string;
    LLM_THINKING_LEVEL?: ThinkingLevel;
  } = {},
): MutableModels => {
  const models = createModels({
    authContext: {
      env: async (name) => {
        const value = (envMap as Record<string, string | undefined>)[name]?.trim();
        return value && value.length > 0 ? value : undefined;
      },
      fileExists: async () => false,
    },
  });
  const modelIds = [
    envMap.AGENT_MODEL,
    envMap.LLM_MODEL,
    envMap.LLM_MODEL_FAST,
    envMap.LLM_MODEL_BALANCED,
    envMap.LLM_MODEL_DEEP,
  ].filter((id): id is string => Boolean(id?.trim()));

  if (isMockEnv(envMap)) models.setProvider(createMockPiProvider(envMap));
  models.setProvider(
    createLightweightAnthropicProvider({
      ...(envMap.LLM_BASE_URL ? { baseUrl: envMap.LLM_BASE_URL } : {}),
      modelIds,
      ...(envMap.LLM_THINKING_LEVEL ? { defaultThinkingLevel: envMap.LLM_THINKING_LEVEL } : {}),
    }),
  );
  models.setProvider(
    createLightweightOpenAiProvider({
      ...(envMap.LLM_BASE_URL ? { baseUrl: envMap.LLM_BASE_URL } : {}),
      modelIds,
      ...(envMap.LLM_THINKING_LEVEL ? { defaultThinkingLevel: envMap.LLM_THINKING_LEVEL } : {}),
    }),
  );
  return models;
};

// Persist the tier in Harness checkpoints. Resolve both catalog and credentials
// together at dispatch, including retries and conversations resumed after approval.
const RUNTIME_PROVIDER_ID = "shiguang-runtime";
export const runtimeRef = (tier: ModelTier): ModelRef => ({
  provider: RUNTIME_PROVIDER_ID,
  modelId: tier,
});

export function createRuntimeModels(
  load: () => Promise<Parameters<typeof resolveModelRef>[0] & { MODEL_STATUS?: ModelStatus }>,
) {
  const models = createShiguangModels();
  const template = models.getModel(
    OPENAI_LIGHT_PROVIDER_ID,
    defaultModelsForProvider("openai").balanced,
  )!;
  models.getModel = (provider, id) => {
    const known = provider === RUNTIME_PROVIDER_ID ? null : lookupPiModel(id);
    if (known) {
      return { ...known, provider, id };
    }
    return {
      ...template,
      provider,
      id,
      name: id,
      input: ["text", "image"],
    };
  };
  models.streamSimple = (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(async () => {
      try {
        const env = await load();
        if (!isMockEnv(env)) requireModelReady(env.MODEL_STATUS ?? { availability: "unverified" });
        // Older conversations stored a concrete provider/model pair.
        const tier =
          model.provider === RUNTIME_PROVIDER_ID
            ? (model.id as ModelTier)
            : ((["fast", "balanced", "deep"] as const).find(
                (t) => resolveModelRef(env, t).modelId === model.id,
              ) ?? "balanced");
        const ref = resolveModelRef(env, tier);
        const registry = createShiguangModels(env);
        const resolved = registry.getModel(ref.provider, ref.modelId);
        if (!resolved) throw new ModelError("invalid_model");
        const events = registry.streamSimple(resolved, context, options);
        for await (const event of events) stream.push(event);
        stream.end(await events.result());
      } catch (error) {
        emitStreamError(stream, model, error, Boolean(options?.signal?.aborted));
      }
    });
    return stream;
  };
  return models;
}

export const completeMessage = async (
  models: Models,
  modelRef: ModelRef,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
): Promise<AssistantMessage> => {
  const model = models.getModel(modelRef.provider, modelRef.modelId);
  if (!model) {
    throw new ModelError("invalid_model");
  }
  return models.completeSimple(
    model,
    {
      systemPrompt,
      messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
    },
    { maxTokens },
  );
};

export const messageText = (message: AssistantMessage): string =>
  message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
