import type {
  Api,
  AssistantMessage,
  ImageContent,
  JsonObject,
  Message,
  Model,
  ProviderStreams,
  StreamOptions,
  TextContent,
  Tool,
  ToolCall,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import {
  createModels,
  createProvider,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  withoutInitialSystemMessage,
} from "@earendil-works/pi-ai/utils/transcript";

export const MOCK_PROVIDER_ID = "shiguang-mock";
export const MOCK_MODEL_ID = "mock-1";
export const ANTHROPIC_LIGHT_PROVIDER_ID = "shiguang-anthropic";
export const OPENAI_LIGHT_PROVIDER_ID = "shiguang-openai";

const MOCK_DIRECTIVE = /\[mock\]\s*(\{[\s\S]*\})/;
const MOCK_DONE_TEXT = "（模拟模型）已按指令完成全部工具调用。";

interface MockStep {
  tool: string;
  args?: JsonObject;
}

interface MockReport {
  kind?: string;
  summary?: string;
  user_facing_message?: string;
}

interface ParsedMockDirective {
  steps: MockStep[];
  report?: MockReport;
  finalText?: string;
}

const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const trimBase = (url: string): string => url.replace(/\/+$/, "");

const extractTextContent = (content: string | (TextContent | ImageContent)[]): string => {
  if (typeof content === "string") return content;
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
};

const parseMockDirective = (text: string): ParsedMockDirective | null => {
  const match = text.match(MOCK_DIRECTIVE);
  const raw = match?.[1];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      tool?: string;
      args?: JsonObject;
      tools?: MockStep[];
      report?: MockReport;
      finalText?: string;
    };
    const steps: MockStep[] = Array.isArray(parsed.tools)
      ? parsed.tools
      : parsed.tool
        ? [{ tool: parsed.tool, args: parsed.args ?? {} }]
        : [];
    if (steps.length === 0 && parsed.report === undefined && parsed.finalText === undefined) {
      return null;
    }
    return {
      steps,
      ...(parsed.report !== undefined ? { report: parsed.report } : {}),
      ...(parsed.finalText !== undefined ? { finalText: parsed.finalText } : {}),
    };
  } catch {
    return null;
  }
};

const emitAssistantTurn = (
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<Api>,
  content: (TextContent | ToolCall)[],
  stopReason: "stop" | "toolUse",
  usage: Usage = emptyUsage(),
  extra?: { responseId?: string; responseModel?: string },
): void => {
  const startedAt = Date.now();
  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...(extra?.responseId ? { responseId: extra.responseId } : {}),
    ...(extra?.responseModel ? { responseModel: extra.responseModel } : {}),
    usage,
    stopReason: "pending",
    timestamp: startedAt,
  };

  stream.push({ type: "start", partial: { ...partial } });

  const built: (TextContent | ToolCall)[] = [];
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (!block) continue;
    if (block.type === "text") {
      built.push({ type: "text", text: "" });
      partial.content = [...built];
      stream.push({ type: "text_start", contentIndex: index, partial: { ...partial } });
      built[index] = { type: "text", text: block.text };
      partial.content = [...built];
      stream.push({
        type: "text_delta",
        contentIndex: index,
        delta: block.text,
        partial: { ...partial },
      });
      stream.push({
        type: "text_end",
        contentIndex: index,
        content: block.text,
        partial: { ...partial },
      });
      continue;
    }

    built.push({ type: "toolCall", id: block.id, name: block.name, arguments: {} });
    partial.content = [...built];
    stream.push({ type: "toolcall_start", contentIndex: index, partial: { ...partial } });
    stream.push({
      type: "toolcall_delta",
      contentIndex: index,
      delta: JSON.stringify(block.arguments),
      partial: { ...partial },
    });
    built[index] = block;
    partial.content = [...built];
    stream.push({
      type: "toolcall_end",
      contentIndex: index,
      toolCall: block,
      partial: { ...partial },
    });
  }

  const finalMessage: AssistantMessage = {
    ...partial,
    content: [...content],
    stopReason,
  };
  stream.push({ type: "done", reason: stopReason, message: finalMessage });
  stream.end(finalMessage);
};

const emitStreamError = (
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<Api>,
  error: unknown,
  aborted: boolean,
): void => {
  const reason: "aborted" | "error" = aborted ? "aborted" : "error";
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: reason,
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
  stream.push({ type: "error", reason, error: message });
  stream.end(message);
};

/**
 * Zero-key deterministic mock provider built on `createProvider()`.
 * Reads `[mock]{...}` from the latest user message in `TranscriptContext` and
 * replays one tool call per turn before optionally calling `report_result` or
 * emitting a final assistant message.
 */
export const createMockPiProvider = (): Provider<Api> => {
  const model: Model<Api> = {
    id: MOCK_MODEL_ID,
    name: "ShiGuang Deterministic Mock",
    api: "shiguang-mock",
    provider: MOCK_PROVIDER_ID,
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };

  const streams: ProviderStreams = {
    stream(requestModel, context, options) {
      const outer = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          if (options?.signal?.aborted) {
            emitStreamError(outer, requestModel, new Error("Aborted"), true);
            return;
          }
          await options?.onResponse?.({ status: 200, headers: {} }, requestModel);

          const lastUserIndex = context.messages.map((m) => m.role).lastIndexOf("user");
          const lastUser = lastUserIndex >= 0 ? context.messages[lastUserIndex] : undefined;
          const said =
            lastUser && lastUser.role === "user" ? extractTextContent(lastUser.content) : "";
          const directive = parseMockDirective(said);

          if (directive) {
            const completed = context.messages
              .slice(lastUserIndex + 1)
              .filter((m) => m.role === "toolResult").length;
            const step = directive.steps[completed];
            if (step) {
              const call: ToolCall = {
                type: "toolCall",
                id: `mock_${crypto.randomUUID()}`,
                name: step.tool,
                arguments: step.args ?? {},
              };
              emitAssistantTurn(outer, requestModel, [call], "toolUse");
              return;
            }

            const hasReportTool = getCurrentTools(context.messages).some(
              (tool) => tool.name === "report_result",
            );
            if (
              directive.report !== undefined ||
              (directive.finalText === undefined && hasReportTool)
            ) {
              const report = directive.report ?? {};
              const reportCall: ToolCall = {
                type: "toolCall",
                id: `mock_${crypto.randomUUID()}`,
                name: "report_result",
                arguments: {
                  kind: report.kind ?? "success",
                  summary: report.summary ?? MOCK_DONE_TEXT,
                  user_facing_message: report.user_facing_message ?? MOCK_DONE_TEXT,
                },
              };
              emitAssistantTurn(outer, requestModel, [reportCall], "toolUse");
              return;
            }

            emitAssistantTurn(
              outer,
              requestModel,
              [{ type: "text", text: directive.finalText ?? MOCK_DONE_TEXT }],
              "stop",
            );
            return;
          }

          const replyText = said
            ? `（模拟模型）已收到：${said.slice(0, 120)}`
            : "（模拟模型）已完成。";
          emitAssistantTurn(outer, requestModel, [{ type: "text", text: replyText }], "stop");
        } catch (error) {
          emitStreamError(outer, requestModel, error, Boolean(options?.signal?.aborted));
        }
      });
      return outer;
    },
    streamSimple(requestModel, context, options) {
      return this.stream(requestModel, context, options);
    },
  };

  return createProvider({
    id: MOCK_PROVIDER_ID,
    name: "ShiGuang Mock",
    baseUrl: "http://localhost:0",
    auth: {
      apiKey: {
        name: "Offline Mock",
        resolve: async () => ({ auth: {}, source: "offline-mock" }),
      },
    },
    models: [model],
    api: streams,
  });
};

const toJsonObject = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};

const parseJsonObject = (raw: string | undefined): JsonObject => {
  if (!raw) return {};
  try {
    return toJsonObject(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
};

const toRecordHeaders = (headers: Headers): Record<string, string> => {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
};

const mergeRequestHeaders = (
  defaults: Record<string, string>,
  override: StreamOptions["headers"],
): Record<string, string> => {
  const merged: Record<string, string> = { ...defaults };
  for (const [key, value] of Object.entries(override ?? {})) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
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

interface AnthropicResponsePayload {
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

/**
 * Pure-fetch Anthropic Messages adapter via `createProvider()` so Cloudflare Workers
 * avoids bundling `@anthropic-ai/sdk`, `bedrock`, and proxy-agent packages.
 */
export const createLightweightAnthropicProvider = (
  options: { baseUrl?: string; defaultModelId?: string } = {},
): Provider<Api> => {
  const baseUrl = trimBase(options.baseUrl ?? "https://api.anthropic.com");
  const modelId = options.defaultModelId ?? "claude-sonnet-5-5";
  const model: Model<Api> = {
    id: modelId,
    name: modelId,
    api: "anthropic-messages",
    provider: ANTHROPIC_LIGHT_PROVIDER_ID,
    baseUrl,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4_096,
  };

  const streams: ProviderStreams = {
    stream(requestModel, context: TranscriptContext, streamOptions) {
      const outer = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          const apiKey = streamOptions?.apiKey;
          if (!apiKey) {
            throw new Error("ANTHROPIC_API_KEY is missing");
          }
          const system = getCurrentSystemPrompt(context.messages);
          const tools: Tool[] = getCurrentTools(context.messages);
          const endpointBase = trimBase(requestModel.baseUrl || baseUrl);
          const endpoint = endpointBase.endsWith("/v1")
            ? `${endpointBase}/messages`
            : `${endpointBase}/v1/messages`;

          let payload: unknown = {
            model: requestModel.id,
            max_tokens: streamOptions?.maxTokens ?? requestModel.maxTokens,
            ...(streamOptions?.temperature !== undefined
              ? { temperature: streamOptions.temperature }
              : {}),
            ...(system ? { system } : {}),
            messages: toAnthropicBodyMessages(context.messages),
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

          const fetchImpl = streamOptions?.fetch ?? globalThis.fetch;
          const response = await fetchImpl(endpoint, {
            method: "POST",
            headers: mergeRequestHeaders(
              {
                "content-type": "application/json",
                "x-api-key": apiKey,
                "anthropic-version": "2023-06-01",
              },
              streamOptions?.headers,
            ),
            ...(streamOptions?.signal ? { signal: streamOptions.signal } : {}),
            body: JSON.stringify(payload),
          });
          await streamOptions?.onResponse?.(
            { status: response.status, headers: toRecordHeaders(response.headers) },
            requestModel,
          );

          const data = (await response.json()) as AnthropicResponsePayload;
          if (!response.ok) {
            throw new Error(
              `Anthropic 调用失败 (${response.status})：${data.error?.message ?? "unknown"}`,
            );
          }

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

          const input = data.usage?.input_tokens ?? 0;
          const output = data.usage?.output_tokens ?? 0;
          const cacheRead = data.usage?.cache_read_input_tokens ?? 0;
          const cacheWrite = data.usage?.cache_creation_input_tokens ?? 0;
          emitAssistantTurn(
            outer,
            requestModel,
            content,
            hasToolCalls ? "toolUse" : "stop",
            {
              input,
              output,
              cacheRead,
              cacheWrite,
              totalTokens: input + output + cacheRead + cacheWrite,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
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
    models: [model],
    api: streams,
  });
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

interface OpenAiResponsePayload {
  id?: string;
  model?: string;
  choices?: Array<{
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

/**
 * Pure-fetch OpenAI-compatible Chat Completions adapter via `createProvider()`
 * without bundling the `openai` SDK or proxy-agent packages.
 */
export const createLightweightOpenAiProvider = (
  options: { baseUrl?: string; defaultModelId?: string } = {},
): Provider<Api> => {
  const baseUrl = trimBase(options.baseUrl ?? "https://api.openai.com/v1");
  const modelId = options.defaultModelId ?? "gpt-4.1-mini";
  const model: Model<Api> = {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: OPENAI_LIGHT_PROVIDER_ID,
    baseUrl,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };

  const streams: ProviderStreams = {
    stream(requestModel, context: TranscriptContext, streamOptions) {
      const outer = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          const apiKey = streamOptions?.apiKey;
          if (!apiKey) {
            throw new Error("LLM_API_KEY is missing");
          }
          const tools: Tool[] = getCurrentTools(context.messages);
          const endpointBase = trimBase(requestModel.baseUrl || baseUrl);
          const endpoint = `${endpointBase}/chat/completions`;

          let payload: unknown = {
            model: requestModel.id,
            max_tokens: streamOptions?.maxTokens ?? requestModel.maxTokens,
            ...(streamOptions?.temperature !== undefined
              ? { temperature: streamOptions.temperature }
              : {}),
            messages: toOpenAiBodyMessages(context.messages),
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

          const fetchImpl = streamOptions?.fetch ?? globalThis.fetch;
          const response = await fetchImpl(endpoint, {
            method: "POST",
            headers: mergeRequestHeaders(
              {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
              },
              streamOptions?.headers,
            ),
            ...(streamOptions?.signal ? { signal: streamOptions.signal } : {}),
            body: JSON.stringify(payload),
          });
          await streamOptions?.onResponse?.(
            { status: response.status, headers: toRecordHeaders(response.headers) },
            requestModel,
          );

          const data = (await response.json()) as OpenAiResponsePayload;
          if (!response.ok) {
            throw new Error(
              `模型调用失败 (${response.status})：${data.error?.message ?? "unknown"}`,
            );
          }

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

          const input = data.usage?.prompt_tokens ?? 0;
          const output = data.usage?.completion_tokens ?? 0;
          emitAssistantTurn(
            outer,
            requestModel,
            content,
            toolCalls.length > 0 ? "toolUse" : "stop",
            {
              input,
              output,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: input + output,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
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
    models: [model],
    api: streams,
  });
};

/**
 * Builds a Workers-safe `MutableModels` registry with explicit `authContext`
 * so `pi-ai` never touches `process.env` or `node:fs`.
 */
export const createPocModels = (envMap: Record<string, string | undefined> = {}): MutableModels => {
  const models = createModels({
    authContext: {
      env: async (name) => {
        const value = envMap[name]?.trim();
        return value && value.length > 0 ? value : undefined;
      },
      fileExists: async () => false,
    },
  });
  models.setProvider(createMockPiProvider());
  models.setProvider(
    createLightweightAnthropicProvider({
      ...(envMap.LLM_BASE_URL ? { baseUrl: envMap.LLM_BASE_URL } : {}),
    }),
  );
  models.setProvider(
    createLightweightOpenAiProvider({
      ...(envMap.LLM_BASE_URL ? { baseUrl: envMap.LLM_BASE_URL } : {}),
    }),
  );
  return models;
};
