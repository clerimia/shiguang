import type { Env } from "../env";
import type { AgentMessage, LlmAdapter, LlmRequest, LlmTurn, ToolCall } from "./types";

const ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-5-5";
const OPENAI_DEFAULT_MODEL = "gpt-4.1-mini";
const DEFAULT_MAX_OUTPUT_TOKENS = 1800;

const trimBase = (url: string): string => url.replace(/\/+$/, "");

const parseToolArguments = (raw: string | undefined): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const anthropicEndpoint = (baseUrl: string | undefined): string => {
  const base = trimBase(baseUrl ?? "https://api.anthropic.com");
  return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
};

interface AnthropicTextBlock {
  type: "text";
  text: string;
}
interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}
type AnthropicBlock = AnthropicTextBlock | AnthropicToolUseBlock | { type: string };

interface AnthropicResponse {
  content?: AnthropicBlock[];
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
}

const toAnthropicMessages = (messages: AgentMessage[]): unknown[] => {
  const output: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const message of messages) {
    if (message.role === "user") {
      output.push({ role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      const content: Array<Record<string, unknown>> = [];
      if (message.content.trim()) content.push({ type: "text", text: message.content });
      for (const call of message.toolCalls) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
      }
      if (content.length > 0) output.push({ role: "assistant", content });
      continue;
    }
    const block = {
      type: "tool_result",
      tool_use_id: message.toolCallId,
      content: message.content,
    };
    const last = output.at(-1);
    if (last?.role === "user" && Array.isArray(last.content)) {
      (last.content as unknown[]).push(block);
    } else {
      output.push({ role: "user", content: [block] });
    }
  }
  return output;
};

const anthropicAdapter = (
  apiKey: string,
  baseUrl: string | undefined,
  model: string,
  maxOutputTokens: number,
): LlmAdapter => ({
  name: "anthropic",
  isMock: false,
  async complete(request: LlmRequest): Promise<LlmTurn> {
    const response = await fetch(anthropicEndpoint(baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({
        model,
        max_tokens: maxOutputTokens,
        system: request.system,
        messages: toAnthropicMessages(request.messages),
        tools: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema,
        })),
      }),
    });
    const data = (await response.json()) as AnthropicResponse;
    if (!response.ok) {
      throw new Error(
        `Anthropic 调用失败 (${response.status})：${data.error?.message ?? "unknown"}`,
      );
    }
    const blocks = data.content ?? [];
    const text = blocks
      .filter((block): block is AnthropicTextBlock => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    const toolCalls: ToolCall[] = blocks
      .filter((block): block is AnthropicToolUseBlock => block.type === "tool_use")
      .map((block) => ({ id: block.id, name: block.name, arguments: block.input ?? {} }));
    return {
      text,
      toolCalls,
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
    };
  },
});

interface OpenAiToolCall {
  id: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: OpenAiToolCall[];
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

const toOpenAiMessages = (request: LlmRequest): unknown[] => [
  { role: "system", content: request.system },
  ...request.messages.map((message) => {
    if (message.role === "user") return { role: "user", content: message.content };
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content || null,
        ...(message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            }
          : {}),
      };
    }
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }),
];

const openAiAdapter = (
  apiKey: string,
  baseUrl: string,
  model: string,
  maxOutputTokens: number,
): LlmAdapter => ({
  name: "openai-compatible",
  isMock: false,
  async complete(request: LlmRequest): Promise<LlmTurn> {
    const response = await fetch(`${trimBase(baseUrl)}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({
        model,
        max_tokens: maxOutputTokens,
        messages: toOpenAiMessages(request),
        tools: request.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          },
        })),
        tool_choice: "auto",
      }),
    });
    const data = (await response.json()) as OpenAiResponse;
    if (!response.ok) {
      throw new Error(`模型调用失败 (${response.status})：${data.error?.message ?? "unknown"}`);
    }
    const message = data.choices?.[0]?.message;
    const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function?.name ?? "unknown",
      arguments: parseToolArguments(call.function?.arguments),
    }));
    return {
      text: message?.content ?? "",
      toolCalls,
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    };
  },
});

interface MockStep {
  tool: string;
  args?: Record<string, unknown>;
}

interface MockReport {
  kind?: string;
  summary?: string;
  user_facing_message?: string;
}

const MOCK_DIRECTIVE = /\[mock\]\s*(\{[\s\S]*\})/;

const MOCK_DONE_TEXT = "（模拟模型）已按指令完成全部工具调用。";

/**
 * The mock can be driven deterministically from a user message so integration
 * tests can exercise tool-driven behaviour without a real model. A message
 * starting with `[mock]{...}` is parsed as a list of tool calls to run, one per
 * turn; once they are exhausted the mock closes the run with `report_result`.
 */
const parseMockDirective = (text: string): { steps: MockStep[]; report: MockReport } | null => {
  const match = text.match(MOCK_DIRECTIVE);
  const raw = match?.[1];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      tool?: string;
      args?: Record<string, unknown>;
      tools?: MockStep[];
      report?: MockReport;
    };
    const steps = Array.isArray(parsed.tools)
      ? parsed.tools
      : parsed.tool
        ? [{ tool: parsed.tool, args: parsed.args ?? {} }]
        : [];
    if (steps.length === 0 && !parsed.report) return null;
    return { steps, report: parsed.report ?? {} };
  } catch {
    return null;
  }
};

const mockAdapter = (): LlmAdapter => ({
  name: "mock",
  isMock: true,
  async complete(request: LlmRequest): Promise<LlmTurn> {
    const lastUserIndex = request.messages.map((message) => message.role).lastIndexOf("user");
    const lastUser = lastUserIndex === -1 ? undefined : request.messages[lastUserIndex];
    const said = lastUser && "content" in lastUser ? lastUser.content : "";
    const directive = parseMockDirective(said);
    if (directive) {
      // Only tool calls made after this directive count, so a run never skips
      // steps because earlier runs in the same session left tool messages.
      const completed = request.messages
        .slice(lastUserIndex + 1)
        .filter((message) => message.role === "tool").length;
      const step = directive.steps[completed];
      if (!step) {
        return {
          text: "",
          toolCalls: [
            {
              id: `mock_${crypto.randomUUID()}`,
              name: "report_result",
              arguments: {
                kind: directive.report.kind ?? "success",
                summary: directive.report.summary ?? MOCK_DONE_TEXT,
                ...(directive.report.user_facing_message !== undefined
                  ? { user_facing_message: directive.report.user_facing_message }
                  : { user_facing_message: MOCK_DONE_TEXT }),
              },
            },
          ],
          inputTokens: 0,
          outputTokens: 0,
        };
      }
      return {
        text: "",
        toolCalls: [
          {
            id: `mock_${crypto.randomUUID()}`,
            name: step.tool,
            arguments: step.args ?? {},
          },
        ],
        inputTokens: 0,
        outputTokens: 0,
      };
    }
    const isQuietWakeup = request.system.includes("会话类型：周期例程运行");
    if (isQuietWakeup) {
      return {
        text: "",
        toolCalls: [
          {
            id: `mock_${crypto.randomUUID()}`,
            name: "report_result",
            arguments: {
              kind: "success",
              summary: "定时唤醒后没有需要打扰用户的事。",
            },
          },
        ],
        inputTokens: 0,
        outputTokens: 0,
      };
    }
    const isTask = request.system.includes("会话类型：后台任务");
    const isHandoff = said.includes("移交");
    const spoken = isTask
      ? `任务已处理完毕（模拟模式）。\n\n> 当前没有配置真实模型，这是一条可验证链路的占位结果。`
      : `我在。${isHandoff ? "已收到你从回廊移交的线索。" : ""}\n\n${
          said ? `你刚才说：「${said.slice(0, 120)}」` : ""
        }\n\n> 现在是本地模拟模型。在 \`.dev.vars\` 中配置 \`ANTHROPIC_API_KEY\`（或 OpenAI 兼容网关）后，我会进行真实推理并调用工具。`;
    return {
      text: "",
      toolCalls: [
        {
          id: `mock_${crypto.randomUUID()}`,
          name: "report_result",
          arguments: { kind: "success", summary: spoken, user_facing_message: spoken },
        },
      ],
      inputTokens: 0,
      outputTokens: 0,
    };
  },
});

export interface LlmOptions {
  model?: string;
  maxOutputTokens?: number;
}

export const createLlm = (env: Env, options: LlmOptions = {}): LlmAdapter => {
  const provider = env.LLM_PROVIDER?.trim().toLowerCase();
  const model = options.model ?? env.LLM_MODEL?.trim() ?? env.AGENT_MODEL?.trim();
  const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (provider === "mock") return mockAdapter();

  if (provider === "openai" || env.LLM_BASE_URL) {
    if (env.LLM_API_KEY && env.LLM_BASE_URL) {
      return openAiAdapter(
        env.LLM_API_KEY,
        env.LLM_BASE_URL,
        model || OPENAI_DEFAULT_MODEL,
        maxOutputTokens,
      );
    }
  }

  if (env.ANTHROPIC_API_KEY) {
    return anthropicAdapter(
      env.ANTHROPIC_API_KEY,
      env.LLM_BASE_URL,
      model || ANTHROPIC_DEFAULT_MODEL,
      maxOutputTokens,
    );
  }

  return mockAdapter();
};
