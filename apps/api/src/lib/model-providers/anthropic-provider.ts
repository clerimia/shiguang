import type {
  Api,
  Message,
  Model,
  ProviderStreams,
  TextContent,
  Tool,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  collapseSystemMessages,
  getCurrentSystemPrompt,
  getCurrentTools,
  withoutInitialSystemMessage,
} from "@earendil-works/pi-ai/utils/transcript";
import type { ThinkingLevel } from "@shiguang/shared";
import { defaultModelsForProvider, modelSupportsTemperature } from "../model-catalog";
import {
  buildCatalog,
  checkPayload,
  combineSignal,
  emitAssistantTurn,
  emitStreamError,
  extractTextContent,
  hydrateModel,
  LLM_TIMEOUT_MS,
  mergeRequestHeaders,
  MIN_TOKENS_FOR_THINKING,
  ModelError,
  readResponse,
  resolveEffectiveThinkingLevel,
  toJsonObject,
  toRecordHeaders,
  trimBase,
} from "./shared";

export const ANTHROPIC_LIGHT_PROVIDER_ID = "shiguang-anthropic";

const DEFAULT_THINKING_BUDGETS: Record<"minimal" | "low" | "medium" | "high", number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
};

const MIN_ANSWER_TOKENS = 1024;

interface AnthropicResponsePayload {
  stop_reason?: string;
  id?: string;
  model?: string;
  content?: Array<
    | { type: "text"; text?: string }
    | { type: "tool_use"; id?: string; name?: string; input?: unknown }
    | { type: string }
  >;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  error?: { message?: string };
}

const anthropicSystem = (messages: Message[]) => {
  const head = messages[0];
  if (head?.role !== "system" || !head.sections?.shiguang_core)
    return getCurrentSystemPrompt(messages);
  const blocks = Object.entries(head.sections).flatMap(([name, text]) =>
    text
      ? [
          {
            type: "text",
            text,
            ...(name === "shiguang_core" ? { cache_control: { type: "ephemeral" } } : {}),
          },
        ]
      : [],
  );
  const base = extractTextContent(head.content);
  if (base) blocks.unshift({ type: "text", text: base });
  return blocks;
};

const toAnthropicBodyMessages = (messages: readonly Message[]): unknown[] => {
  const output: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const message of withoutInitialSystemMessage([...messages])) {
    if (message.role === "system") {
      const text = extractTextContent(message.content);
      if (text) output.push({ role: "user", content: text });
      continue;
    }
    if (message.role === "user") {
      output.push({ role: "user", content: extractTextContent(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const block of message.content) {
        if (block.type === "text" && block.text) {
          blocks.push({ type: "text", text: block.text });
        } else if (block.type === "toolCall") {
          blocks.push({
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.arguments,
          });
        }
      }
      if (blocks.length > 0) output.push({ role: "assistant", content: blocks });
      continue;
    }
    if (message.role === "toolResult") {
      const block = {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: extractTextContent(message.content),
        ...(message.isError ? { is_error: true } : {}),
      };
      const last = output.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) {
        (last.content as unknown[]).push(block);
      } else {
        output.push({ role: "user", content: [block] });
      }
    }
  }
  return output;
};

export const buildAnthropicThinkingParams = (
  model: Model<Api>,
  requested: ThinkingLevel | null | undefined,
  maxTokens: number,
): {
  thinkingEnabled: boolean;
  maxTokens: number;
  thinking?: Record<string, unknown>;
  outputConfig?: Record<string, unknown>;
} => {
  if (maxTokens < MIN_TOKENS_FOR_THINKING) {
    return { thinkingEnabled: false, maxTokens };
  }
  const level = resolveEffectiveThinkingLevel(model, requested);
  if (!level || level === "off") {
    return { thinkingEnabled: false, maxTokens };
  }
  const compat = model.compat as { forceAdaptiveThinking?: boolean } | undefined;
  if (compat?.forceAdaptiveThinking === true) {
    const mapped = model.thinkingLevelMap?.[level];
    const effort =
      typeof mapped === "string"
        ? mapped
        : level === "minimal" || level === "low"
          ? "low"
          : level === "medium"
            ? "medium"
            : level === "xhigh"
              ? "xhigh"
              : level === "max"
                ? "max"
                : "high";
    return {
      thinkingEnabled: true,
      maxTokens,
      thinking: { type: "adaptive" },
      outputConfig: { effort },
    };
  }
  const budgetKey: "minimal" | "low" | "medium" | "high" =
    level === "xhigh" || level === "max" ? "high" : level;
  const rawBudget = DEFAULT_THINKING_BUDGETS[budgetKey];
  const modelCap =
    model.maxTokens > 0 ? model.maxTokens : Math.max(maxTokens, rawBudget + MIN_ANSWER_TOKENS);
  const adjustedMax = Math.min(Math.max(maxTokens, rawBudget + MIN_ANSWER_TOKENS), modelCap);
  const clampedBudget = Math.min(rawBudget, Math.max(0, adjustedMax - MIN_ANSWER_TOKENS));
  if (clampedBudget < 1024) {
    return { thinkingEnabled: false, maxTokens };
  }
  return {
    thinkingEnabled: true,
    maxTokens: adjustedMax,
    thinking: { type: "enabled", budget_tokens: clampedBudget },
  };
};

/**
 * Pure-fetch Anthropic Messages adapter via `createProvider()` so Cloudflare Workers
 * avoids bundling `@anthropic-ai/sdk`, `bedrock`, and proxy-agent packages.
 */
export const createLightweightAnthropicProvider = (
  options: {
    baseUrl?: string;
    modelIds?: readonly string[];
    defaultThinkingLevel?: ThinkingLevel;
  } = {},
): Provider<Api> => {
  const baseUrl = trimBase(options.baseUrl ?? "https://api.anthropic.com");
  const anthropicDefaults = defaultModelsForProvider("anthropic");
  const models = buildCatalog(
    [
      anthropicDefaults.fast,
      anthropicDefaults.balanced,
      anthropicDefaults.deep,
      ...(options.modelIds ?? []),
    ],
    (id) =>
      hydrateModel(
        id,
        "anthropic-messages",
        ANTHROPIC_LIGHT_PROVIDER_ID,
        baseUrl,
        "anthropic",
        200_000,
      ),
  );

  const streams: ProviderStreams = {
    stream(requestModel, context: TranscriptContext, streamOptions) {
      const outer = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          const apiKey = streamOptions?.apiKey;
          if (!apiKey) {
            throw new ModelError("not_configured");
          }
          const collapsed = collapseSystemMessages(context);
          const system = anthropicSystem(collapsed.messages);
          const tools: Tool[] = getCurrentTools(collapsed.messages);
          const endpointBase = trimBase(requestModel.baseUrl || baseUrl);
          const endpoint = endpointBase.endsWith("/v1")
            ? `${endpointBase}/messages`
            : `${endpointBase}/v1/messages`;

          const requestedThinking =
            (streamOptions as { reasoning?: ThinkingLevel } | undefined)?.reasoning ??
            options.defaultThinkingLevel;
          const baseMaxTokens =
            streamOptions?.maxTokens ?? Math.min(requestModel.maxTokens, 16_384);
          const thinkingParams = buildAnthropicThinkingParams(
            requestModel,
            requestedThinking,
            baseMaxTokens,
          );

          let payload: unknown = {
            model: requestModel.id,
            max_tokens: thinkingParams.maxTokens,
            // Anthropic Messages API rejects `temperature` whenever thinking is enabled.
            ...(!thinkingParams.thinkingEnabled &&
            streamOptions?.temperature !== undefined &&
            modelSupportsTemperature(requestModel)
              ? { temperature: streamOptions.temperature }
              : {}),
            ...(thinkingParams.thinking ? { thinking: thinkingParams.thinking } : {}),
            ...(thinkingParams.outputConfig ? { output_config: thinkingParams.outputConfig } : {}),
            ...(system ? { system } : {}),
            messages: toAnthropicBodyMessages(collapsed.messages),
            ...(tools.length > 0
              ? {
                  tools: tools.map((tool) => ({
                    name: tool.name,
                    description: tool.description,
                    input_schema: tool.parameters,
                  })),
                }
              : {}),
          };
          if (streamOptions?.onPayload) {
            const replaced = await streamOptions.onPayload(payload, requestModel);
            if (replaced !== undefined) payload = replaced;
          }
          checkPayload(payload);

          const fetchImpl: typeof fetch =
            streamOptions?.fetch ?? ((input, init) => globalThis.fetch(input, init));
          const response = await fetchImpl(endpoint, {
            method: "POST",
            redirect: "manual",
            headers: mergeRequestHeaders(
              {
                "content-type": "application/json",
                "x-api-key": apiKey,
                "anthropic-version": "2023-06-01",
              },
              streamOptions?.headers,
            ),
            signal: combineSignal(streamOptions?.signal, LLM_TIMEOUT_MS),
            body: JSON.stringify(payload),
          });
          await streamOptions?.onResponse?.(
            { status: response.status, headers: toRecordHeaders(response.headers) },
            requestModel,
          );

          const { data, usage } = await readResponse<AnthropicResponsePayload>(response);

          const content: (TextContent | ToolCall)[] = [];
          let hasToolCalls = false;
          for (const block of data.content ?? []) {
            if (block.type === "text" && "text" in block && typeof block.text === "string") {
              content.push({ type: "text", text: block.text });
            } else if (block.type === "tool_use" && "name" in block) {
              hasToolCalls = true;
              content.push({
                type: "toolCall",
                id: block.id ?? `tool_${crypto.randomUUID()}`,
                name: block.name ?? "unknown",
                arguments: toJsonObject(block.input),
              });
            }
          }

          if (!content.length) throw new ModelError("invalid response", usage);
          emitAssistantTurn(
            outer,
            requestModel,
            content,
            hasToolCalls ? "toolUse" : data.stop_reason === "max_tokens" ? "length" : "stop",
            usage,
            {
              ...(data.id ? { responseId: data.id } : {}),
              ...(data.model ? { responseModel: data.model } : {}),
            },
          );
        } catch (error) {
          emitStreamError(outer, requestModel, error, Boolean(streamOptions?.signal?.aborted));
        }
      });
      return outer;
    },
    streamSimple(requestModel, context, streamOptions) {
      return this.stream(requestModel, context, streamOptions);
    },
  };

  return createProvider({
    id: ANTHROPIC_LIGHT_PROVIDER_ID,
    name: "ShiGuang Anthropic (fetch)",
    baseUrl,
    auth: {
      apiKey: {
        name: "Anthropic API Key",
        resolve: async ({ ctx, credential, signal }) => {
          signal.throwIfAborted();
          const key = credential?.key ?? (await ctx.env("ANTHROPIC_API_KEY"));
          return key ? { auth: { apiKey: key }, source: "ANTHROPIC_API_KEY" } : undefined;
        },
      },
    },
    models,
    api: streams,
  });
};
