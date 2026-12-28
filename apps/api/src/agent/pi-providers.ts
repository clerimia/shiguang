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
  clampThinkingLevel,
  createModels,
  createProvider,
  type Models,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  collapseSystemMessages,
  getCurrentSystemPrompt,
  getCurrentTools,
  withoutInitialSystemMessage,
} from "@earendil-works/pi-ai/utils/transcript";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { ModelTier, ThinkingLevel } from "@shiguang/shared";
import type { Env } from "../env";
import {
  classifyModelFailure,
  isModelFailureReason,
  modelFailureFrom,
  type ModelFailure,
  type ModelFailureReason,
  type ModelStatus,
} from "../services/model-availability";
import { defaultModelsForProvider, lookupPiModel, modelSupportsTemperature } from "./model-catalog";
import { modelNameFor } from "./profile";

export const MOCK_PROVIDER_ID = "shiguang-mock";
export const MOCK_MODEL_ID = "mock-1";
export const ANTHROPIC_LIGHT_PROVIDER_ID = "shiguang-anthropic";
export const OPENAI_LIGHT_PROVIDER_ID = "shiguang-openai";

const MOCK_DIRECTIVE = /\[mock\]\s*(\{[\s\S]*\})/;
const MOCK_DONE_TEXT = "（模拟模型）已按指令完成全部工具调用。";
const LLM_TIMEOUT_MS = 90_000;

interface MockStep {
  tool: string;
  args?: JsonObject;
}

interface MockQuestion {
  text: string;
  options?: string[];
}

interface MockReport {
  kind?: string;
  summary?: string;
  user_facing_message?: string;
  question?: MockQuestion;
}

interface MockUsageOverride {
  input?: number;
  output?: number;
}

interface ParsedMockDirective {
  steps: MockStep[];
  report?: MockReport;
  finalText?: string;
  usage?: MockUsageOverride;
}

export const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const estimateMockUsage = (
  context: TranscriptContext,
  content: (TextContent | ToolCall)[],
  override?: MockUsageOverride,
): Usage => {
  const input =
    override?.input !== undefined
      ? Math.max(0, Math.floor(override.input))
      : Math.max(1, Math.ceil(JSON.stringify(context.messages).length / 4));
  const output =
    override?.output !== undefined
      ? Math.max(0, Math.floor(override.output))
      : Math.max(1, Math.ceil(JSON.stringify(content).length / 4));
  const totalTokens = input + output;
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
};

const trimBase = (url: string): string => url.replace(/\/+$/, "");

const combineSignal = (outer: AbortSignal | undefined, timeoutMs: number): AbortSignal => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!outer) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([outer, timeoutSignal]);
  }
  const controller = new AbortController();
  const forward = (source: AbortSignal) => () => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  if (outer.aborted) controller.abort(outer.reason);
  else outer.addEventListener("abort", forward(outer), { once: true });
  timeoutSignal.addEventListener("abort", forward(timeoutSignal), { once: true });
  return controller.signal;
};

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
      usage?: MockUsageOverride;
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
      ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
    };
  } catch {
    return null;
  }
};

const mockImport = (path: string, image: boolean, messages: Message[]): ParsedMockDirective => {
  const steps: MockStep[] = [{ tool: "memory_read", args: { path } }];
  const read = messages.find((m) => m.role === "toolResult" && m.toolName === "memory_read");
  const lines =
    read?.role === "toolResult" ? extractTextContent(read.content).split("\n").slice(1) : [];
  const facts = lines
    .map((line) => line.trim())
    .filter((line) => line && !/^(#|<!--|\[下载原件\]|\[mock\])/.test(line))
    .slice(0, 3);
  if (!image && facts.length) {
    steps.push({
      tool: "memory_write",
      args: {
        path: path.replace(/\.md$/, "-整理.md"),
        content_md: `${facts.join("\n").slice(0, 500)}\n\n来源：${path}`,
      },
    });
  }
  const summary = image ? "图片已保存，模拟模型无法识别图片内容。" : "已读取导入笔记。";
  return { steps, report: { summary, user_facing_message: summary } };
};

const buildReportArguments = (
  report: MockReport | undefined,
  defaultUserFacing: boolean,
): JsonObject => {
  const args: JsonObject = {
    kind: report?.kind ?? "success",
    summary: report?.summary ?? MOCK_DONE_TEXT,
  };
  if (defaultUserFacing) {
    args.user_facing_message = MOCK_DONE_TEXT;
  } else if (report?.user_facing_message !== undefined) {
    args.user_facing_message = report.user_facing_message;
  }
  if (report?.question) {
    const question: JsonObject = { text: report.question.text };
    if (Array.isArray(report.question.options)) {
      question.options = report.question.options;
    }
    args.question = question;
  }
  return args;
};

const emitAssistantTurn = (
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<Api>,
  content: (TextContent | ToolCall)[],
  stopReason: "stop" | "toolUse" | "length",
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

// Only these fixed markers cross the provider boundary. pi-durable recognizes
// the retry and context-overflow markers before deciding how to resume.
export class ModelError extends Error {
  readonly reason: ModelFailureReason;
  constructor(
    marker:
      | ModelFailureReason
      | "hold"
      | "billing"
      | "rate limit"
      | "server error"
      | "context_length_exceeded"
      | "invalid response"
      | "request rejected",
    public usage?: Usage,
    public retry_after?: number,
  ) {
    super(
      marker === "rate_limited" ? "rate limit" : marker === "unavailable" ? "server error" : marker,
    );
    this.reason = isModelFailureReason(marker)
      ? marker
      : modelFailureFrom({ message: marker }).reason;
  }
}

export function requireModelReady(status: ModelStatus): void {
  if (status.availability !== "ready")
    throw new ModelError(status.reason ?? "not_configured", undefined, status.retry_after);
}

// pi-durable reports and skips throwing hooks. Return a replacement body instead
// and reject it here, before any adapter starts a request.
export const rejectPayload = (error: unknown) => {
  if (!(error instanceof ModelError)) return { payload: { shiguangBlocked: "request rejected" } };
  const failure = modelFailureFrom(error);
  return {
    payload: {
      shiguangBlocked: error.message === "hold" ? "hold" : failure.reason,
      ...(failure.retry_after !== undefined ? { retry_after: failure.retry_after } : {}),
    },
  };
};

const checkPayload = (payload: unknown) => {
  if (!payload || typeof payload !== "object" || !("shiguangBlocked" in payload)) return;
  const reason = payload.shiguangBlocked;
  if (isModelFailureReason(reason))
    throw new ModelError(reason, undefined, modelFailureFrom(payload).retry_after);
  throw new ModelError(reason === "hold" ? "hold" : "request rejected");
};

const providerError = (response: Response, body: unknown, raw: string): ModelError => {
  if (
    response.status === 413 ||
    /context[_ ](?:length|window)[_ ]exceeded|maximum context length|exceeds the context window|prompt (?:is )?too long|request_too_large/i.test(
      raw,
    )
  )
    return new ModelError("context_length_exceeded");
  const failure = classifyModelFailure(response.status, body, response.headers.get("retry-after"));
  return new ModelError(failure.reason, undefined, failure.retry_after);
};

const readResponse = async <T,>(response: Response): Promise<{ data: T; usage: Usage }> => {
  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw response.ok ? new ModelError("invalid response") : providerError(response, null, raw);
  }
  const counts = data?.usage;
  const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0);
  const input = count(counts?.input_tokens ?? counts?.prompt_tokens);
  const output = count(counts?.output_tokens ?? counts?.completion_tokens);
  const cacheRead = count(counts?.cache_read_input_tokens);
  const cacheWrite = count(counts?.cache_creation_input_tokens);
  const usage = {
    ...emptyUsage(),
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
  };
  if (!response.ok || data?.error) {
    const error = providerError(response, data, raw);
    error.usage = usage;
    throw error;
  }
  if (!data) throw new ModelError("invalid response", usage);
  return { data: data as T, usage };
};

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

const emitStreamError = (
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<Api>,
  error: unknown,
  aborted: boolean,
): void => {
  const reason: "aborted" | "error" = aborted ? "aborted" : "error";
  const message: AssistantMessage & ModelFailure = {
    ...modelFailureFrom(error),
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: (error instanceof ModelError && error.usage) || emptyUsage(),
    stopReason: reason,
    errorMessage: aborted
      ? "aborted"
      : error instanceof ModelError
        ? error.message
        : "server error",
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
export const createMockPiProvider = (
  env: Pick<Env, "APP_ENV" | "LLM_PROVIDER"> = {},
): Provider<Api> => {
  if (!isMockEnv(env)) throw new ModelError("not_configured");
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
          const payload = await options?.onPayload?.({ model: requestModel.id }, requestModel);
          checkPayload(payload);
          await options?.onResponse?.({ status: 200, headers: {} }, requestModel);

          const lastUserIndex = context.messages.map((m) => m.role).lastIndexOf("user");
          const lastUser = lastUserIndex >= 0 ? context.messages[lastUserIndex] : undefined;
          const said =
            lastUser && lastUser.role === "user" ? extractTextContent(lastUser.content) : "";
          const directive =
            payload &&
            typeof payload === "object" &&
            "importPath" in payload &&
            typeof payload.importPath === "string"
              ? mockImport(
                  payload.importPath,
                  "image" in payload && Boolean(payload.image),
                  context.messages.slice(lastUserIndex + 1),
                )
              : parseMockDirective(said);
          const hasReportTool = getCurrentTools(context.messages).some(
            (tool) => tool.name === "report_result",
          );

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
              const content: (TextContent | ToolCall)[] = [call];
              emitAssistantTurn(
                outer,
                requestModel,
                content,
                "toolUse",
                estimateMockUsage(context, content, directive.usage),
              );
              return;
            }

            if (
              directive.report !== undefined ||
              (directive.finalText === undefined && hasReportTool)
            ) {
              const reportCall: ToolCall = {
                type: "toolCall",
                id: `mock_${crypto.randomUUID()}`,
                name: "report_result",
                arguments: buildReportArguments(directive.report, directive.report === undefined),
              };
              const content: (TextContent | ToolCall)[] = [reportCall];
              emitAssistantTurn(
                outer,
                requestModel,
                content,
                "toolUse",
                estimateMockUsage(context, content, directive.usage),
              );
              return;
            }

            const content: (TextContent | ToolCall)[] = [
              { type: "text", text: directive.finalText ?? MOCK_DONE_TEXT },
            ];
            emitAssistantTurn(
              outer,
              requestModel,
              content,
              "stop",
              estimateMockUsage(context, content, directive.usage),
            );
            return;
          }

          const systemPrompt = getCurrentSystemPrompt(context.messages);
          if (
            systemPrompt.includes("会话类型：定时任务") ||
            systemPrompt.includes("会话类型：周期例程运行")
          ) {
            const content: (TextContent | ToolCall)[] = hasReportTool
              ? [
                  {
                    type: "toolCall",
                    id: `mock_${crypto.randomUUID()}`,
                    name: "report_result",
                    arguments: {
                      kind: "success",
                      summary: "定时唤醒后没有需要打扰用户的事。",
                    },
                  },
                ]
              : [{ type: "text", text: "定时唤醒后没有需要打扰用户的事。" }];
            emitAssistantTurn(
              outer,
              requestModel,
              content,
              hasReportTool ? "toolUse" : "stop",
              estimateMockUsage(context, content),
            );
            return;
          }

          if (systemPrompt.includes("会话类型：夜间 Dreaming")) {
            const content: (TextContent | ToolCall)[] = hasReportTool
              ? [
                  {
                    type: "toolCall",
                    id: `mock_${crypto.randomUUID()}`,
                    name: "report_result",
                    arguments: {
                      kind: "success",
                      summary: "夜间整理完成，当前没有值得新增或改写的长期记忆。",
                    },
                  },
                ]
              : [{ type: "text", text: "夜间整理完成。" }];
            emitAssistantTurn(
              outer,
              requestModel,
              content,
              hasReportTool ? "toolUse" : "stop",
              estimateMockUsage(context, content),
            );
            return;
          }

          if (said.includes("[后台任务回执]")) {
            const receiptSummary = said.slice(0, 200);
            const spoken = `后台任务已有结果：${receiptSummary}`;
            const content: (TextContent | ToolCall)[] = hasReportTool
              ? [
                  {
                    type: "toolCall",
                    id: `mock_${crypto.randomUUID()}`,
                    name: "report_result",
                    arguments: {
                      kind: "success",
                      summary: spoken,
                      user_facing_message: spoken,
                    },
                  },
                ]
              : [{ type: "text", text: spoken }];
            emitAssistantTurn(
              outer,
              requestModel,
              content,
              hasReportTool ? "toolUse" : "stop",
              estimateMockUsage(context, content),
            );
            return;
          }

          const isTask = systemPrompt.includes("会话类型：后台任务");
          const isHandoff = said.includes("引用") || said.includes("拾光") || said.includes("移交");
          const spoken = isTask
            ? "任务已处理完毕（模拟模式）。\n\n> 当前没有配置真实模型，这是一条可验证链路的占位结果。"
            : `我在。${isHandoff ? "已收到你从拾光引用的内容。" : ""}\n\n${
                said ? `你刚才说：「${said.slice(0, 120)}」` : ""
              }\n\n> 现在是本地模拟模型。可在「设置 → 模型与用量」中配置模型密钥，或在 \`.dev.vars\` 中设置 \`ANTHROPIC_API_KEY\` / OpenAI 兼容网关。`;

          const content: (TextContent | ToolCall)[] = hasReportTool
            ? [
                {
                  type: "toolCall",
                  id: `mock_${crypto.randomUUID()}`,
                  name: "report_result",
                  arguments: {
                    kind: "success",
                    summary: spoken,
                    user_facing_message: spoken,
                  },
                },
              ]
            : [{ type: "text", text: spoken }];
          emitAssistantTurn(
            outer,
            requestModel,
            content,
            hasReportTool ? "toolUse" : "stop",
            estimateMockUsage(context, content),
          );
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

const buildCatalog = (
  ids: readonly string[],
  factory: (id: string) => Model<Api>,
): Model<Api>[] => {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  return unique.map(factory);
};

/**
 * Pure-fetch Anthropic Messages adapter via `createProvider()` so Cloudflare Workers
 * avoids bundling `@anthropic-ai/sdk`, `bedrock`, and proxy-agent packages.
 */
const hydrateModel = <TApi extends Api>(
  id: string,
  api: TApi,
  providerId: string,
  baseUrl: string,
  providerHint: string,
  fallbackContextWindow: number,
): Model<TApi> => {
  const known = lookupPiModel(id, providerHint);
  if (known) {
    return {
      ...known,
      id,
      api,
      provider: providerId,
      baseUrl,
    } as Model<TApi>;
  }
  return {
    id,
    name: id,
    api,
    provider: providerId,
    baseUrl,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: fallbackContextWindow,
    maxTokens: 4_096,
  };
};

const DEFAULT_THINKING_BUDGETS: Record<"minimal" | "low" | "medium" | "high", number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
};

const MIN_ANSWER_TOKENS = 1024;
const MIN_TOKENS_FOR_THINKING = 17;

/**
 * Resolves the effective thinking level for a model:
 * - Returns `undefined` when no level was explicitly requested.
 * - Uses `@earendil-works/pi-ai`'s `clampThinkingLevel` for known catalog / reasoning models.
 * - Passes through non-`off` levels safely for unknown OpenAI-compatible models.
 */
export const resolveEffectiveThinkingLevel = (
  model: Model<Api>,
  requested: ThinkingLevel | null | undefined,
): ThinkingLevel | undefined => {
  if (!requested) return undefined;
  const known = Boolean(lookupPiModel(model.id)) || model.reasoning;
  if (known) {
    return clampThinkingLevel(model, requested);
  }
  if (requested === "off") return undefined;
  return requested === "max" ? "high" : requested;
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

export const isMockEnv = (
  env: Pick<Env, "APP_ENV" | "LLM_PROVIDER" | "LLM_BASE_URL" | "LLM_API_KEY" | "ANTHROPIC_API_KEY">,
): boolean => env.APP_ENV === "development" && env.LLM_PROVIDER?.trim().toLowerCase() === "mock";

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
