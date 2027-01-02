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
  parseJsonObject,
  readResponse,
  resolveEffectiveThinkingLevel,
  toRecordHeaders,
  trimBase,
} from "./shared";

export const OPENAI_LIGHT_PROVIDER_ID = "shiguang-openai";

interface OpenAiResponsePayload {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

export const buildOpenAiReasoningEffort = (
  model: Model<Api>,
  requested: ThinkingLevel | null | undefined,
): string | undefined => {
  const level = resolveEffectiveThinkingLevel(model, requested);
  if (!level || level === "off") return undefined;
  const mapped = model.thinkingLevelMap?.[level];
  if (mapped === null) return undefined;
  if (typeof mapped === "string") return mapped;
  return level === "max" ? "high" : level;
};

const toOpenAiBodyMessages = (messages: readonly Message[]): unknown[] => {
  const systemPrompt = getCurrentSystemPrompt(messages);
  const bodyMessages: unknown[] = systemPrompt ? [{ role: "system", content: systemPrompt }] : [];
  for (const message of withoutInitialSystemMessage([...messages])) {
    if (message.role === "system") {
      const text = extractTextContent(message.content);
      if (text) bodyMessages.push({ role: "system", content: text });
      continue;
    }
    if (message.role === "user") {
      bodyMessages.push({ role: "user", content: extractTextContent(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const toolCalls = message.content.filter(
        (block): block is ToolCall => block.type === "toolCall",
      );
      bodyMessages.push({
        role: "assistant",
        content: text || null,
        ...(toolCalls.length > 0
          ? {
              tool_calls: toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.arguments),
                },
              })),
            }
          : {}),
      });
      continue;
    }
    if (message.role === "toolResult") {
      bodyMessages.push({
        role: "tool",
        tool_call_id: message.toolCallId,
        content: extractTextContent(message.content),
      });
    }
  }
  return bodyMessages;
};

/**
 * Pure-fetch OpenAI-compatible Chat Completions adapter via `createProvider()`
 * without bundling the `openai` SDK or proxy-agent packages.
 */
export const createLightweightOpenAiProvider = (
  options: {
    baseUrl?: string;
    modelIds?: readonly string[];
    defaultThinkingLevel?: ThinkingLevel;
  } = {},
): Provider<Api> => {
  const baseUrl = trimBase(options.baseUrl ?? "https://api.openai.com/v1");
  const openAiDefaults = defaultModelsForProvider("openai");
  const anthropicDefaults = defaultModelsForProvider("anthropic");
  const models = buildCatalog(
    [
      openAiDefaults.fast,
      openAiDefaults.balanced,
      openAiDefaults.deep,
      anthropicDefaults.fast,
      anthropicDefaults.balanced,
      anthropicDefaults.deep,
      ...(options.modelIds ?? []),
    ],
    (id) =>
      hydrateModel(id, "openai-completions", OPENAI_LIGHT_PROVIDER_ID, baseUrl, "openai", 128_000),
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
          const tools: Tool[] = getCurrentTools(collapsed.messages);
          const endpointBase = trimBase(requestModel.baseUrl || baseUrl);
          const endpoint = `${endpointBase}/chat/completions`;
          const maxTokensField =
            (requestModel.compat as { maxTokensField?: string } | undefined)?.maxTokensField ===
            "max_completion_tokens"
              ? "max_completion_tokens"
              : "max_tokens";
          const requestedThinking =
            (streamOptions as { reasoning?: ThinkingLevel } | undefined)?.reasoning ??
            options.defaultThinkingLevel;
          const baseMaxTokens =
            streamOptions?.maxTokens ?? Math.min(requestModel.maxTokens, 16_384);
          const reasoningEffort =
            baseMaxTokens >= MIN_TOKENS_FOR_THINKING
              ? buildOpenAiReasoningEffort(requestModel, requestedThinking)
              : undefined;

          let payload: unknown = {
            model: requestModel.id,
            [maxTokensField]: baseMaxTokens,
            ...(streamOptions?.temperature !== undefined && modelSupportsTemperature(requestModel)
              ? { temperature: streamOptions.temperature }
              : {}),
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            messages: toOpenAiBodyMessages(collapsed.messages),
            ...(tools.length > 0
              ? {
                  tools: tools.map((tool) => ({
                    type: "function",
                    function: {
                      name: tool.name,
                      description: tool.description,
                      parameters: tool.parameters,
                    },
                  })),
                  tool_choice: "auto",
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
                authorization: `Bearer ${apiKey}`,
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

          const { data, usage } = await readResponse<OpenAiResponsePayload>(response);

          const message = data.choices?.[0]?.message;
          const content: (TextContent | ToolCall)[] = [];
          if (message?.content) {
            content.push({ type: "text", text: message.content });
          }
          const toolCalls = message?.tool_calls ?? [];
          for (const call of toolCalls) {
            content.push({
              type: "toolCall",
              id: call.id ?? `tool_${crypto.randomUUID()}`,
              name: call.function?.name ?? "unknown",
              arguments: parseJsonObject(call.function?.arguments),
            });
          }

          if (!content.length) throw new ModelError("invalid response", usage);
          emitAssistantTurn(
            outer,
            requestModel,
            content,
            toolCalls.length > 0
              ? "toolUse"
              : data.choices?.[0]?.finish_reason === "length"
                ? "length"
                : "stop",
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
    id: OPENAI_LIGHT_PROVIDER_ID,
    name: "ShiGuang OpenAI-Compatible (fetch)",
    baseUrl,
    auth: {
      apiKey: {
        name: "OpenAI-Compatible API Key",
        resolve: async ({ ctx, credential, signal }) => {
          signal.throwIfAborted();
          const key = credential?.key ?? (await ctx.env("LLM_API_KEY"));
          return key ? { auth: { apiKey: key }, source: "LLM_API_KEY" } : undefined;
        },
      },
    },
    models,
    api: streams,
  });
};
