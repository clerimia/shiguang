import type {
  Api,
  AssistantMessage,
  ImageContent,
  JsonObject,
  Model,
  StreamOptions,
  TextContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import type { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ThinkingLevel } from "@shiguang/shared";
import type { Env } from "../../env";
import {
  classifyModelFailure,
  isModelFailureReason,
  modelFailureFrom,
  type ModelFailure,
  type ModelFailureReason,
  type ModelStatus,
} from "../../services/model-availability";
import { lookupPiModel } from "../model-catalog";

export const LLM_TIMEOUT_MS = 90_000;
export const MIN_TOKENS_FOR_THINKING = 17;

export const isMockEnv = (
  env: Pick<Env, "APP_ENV" | "LLM_PROVIDER" | "LLM_BASE_URL" | "LLM_API_KEY" | "ANTHROPIC_API_KEY">,
): boolean => env.APP_ENV === "development" && env.LLM_PROVIDER?.trim().toLowerCase() === "mock";

export const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

export const trimBase = (url: string): string => url.replace(/\/+$/, "");

export const combineSignal = (outer: AbortSignal | undefined, timeoutMs: number): AbortSignal => {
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

export const extractTextContent = (content: string | (TextContent | ImageContent)[]): string => {
  if (typeof content === "string") return content;
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
};

export const toJsonObject = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};

export const parseJsonObject = (raw: string | undefined): JsonObject => {
  if (!raw) return {};
  try {
    return toJsonObject(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
};

export const toRecordHeaders = (headers: Headers): Record<string, string> => {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
};

export const mergeRequestHeaders = (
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

export const buildCatalog = (
  ids: readonly string[],
  factory: (id: string) => Model<Api>,
): Model<Api>[] => {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  return unique.map(factory);
};

export const hydrateModel = <TApi extends Api>(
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

export const emitAssistantTurn = (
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

export const checkPayload = (payload: unknown) => {
  if (!payload || typeof payload !== "object" || !("shiguangBlocked" in payload)) return;
  const reason = payload.shiguangBlocked;
  if (isModelFailureReason(reason))
    throw new ModelError(reason, undefined, modelFailureFrom(payload).retry_after);
  throw new ModelError(reason === "hold" ? "hold" : "request rejected");
};

export const providerError = (response: Response, body: unknown, raw: string): ModelError => {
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

export const readResponse = async <T>(response: Response): Promise<{ data: T; usage: Usage }> => {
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

export const emitStreamError = (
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
