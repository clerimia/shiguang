import type { Env } from "../env";
import type { AgentMessage, LlmAdapter, LlmRequest, LlmTurn, ToolCall } from "./types";

const ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-5-5";
const OPENAI_DEFAULT_MODEL = "gpt-4.1-mini";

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
        max_tokens: 1800,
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

const openAiAdapter = (apiKey: string, baseUrl: string, model: string): LlmAdapter => ({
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

const mockAdapter = (): LlmAdapter => ({
  name: "mock",
  isMock: true,
  async complete(request: LlmRequest): Promise<LlmTurn> {
    const isQuietWakeup = request.system.includes("会话类型：定时唤醒");
    if (isQuietWakeup) {
      return {
        text: "",
        toolCalls: [
          {
            id: `mock_${crypto.randomUUID()}`,
            name: "stay_silent",
            arguments: { reason: "模拟模型：定时唤醒默认安静结束" },
          },
        ],
        inputTokens: 0,
        outputTokens: 0,
      };
    }
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const said = lastUser && "content" in lastUser ? lastUser.content : "";
    const isTask = request.system.includes("会话类型：后台任务");
    const isHandoff = said.includes("移交");
    const text = isTask
      ? `任务已处理完毕（模拟模式）。\n\n> 当前没有配置真实模型，这是一条可验证链路的占位结果。`
      : `我在。${isHandoff ? "已收到你从回廊移交的线索。" : ""}\n\n${
          said ? `你刚才说：「${said.slice(0, 120)}」` : ""
        }\n\n> 现在是本地模拟模型。在 \`.dev.vars\` 中配置 \`ANTHROPIC_API_KEY\`（或 OpenAI 兼容网关）后，我会进行真实推理并调用工具。`;
    return { text, toolCalls: [], inputTokens: 0, outputTokens: 0 };
  },
});

export const createLlm = (env: Env): LlmAdapter => {
  const provider = env.LLM_PROVIDER?.trim().toLowerCase();
  const model = env.LLM_MODEL?.trim() || env.AGENT_MODEL?.trim();
  if (provider === "mock") return mockAdapter();

  if (provider === "openai" || env.LLM_BASE_URL) {
    if (env.LLM_API_KEY && env.LLM_BASE_URL) {
      return openAiAdapter(env.LLM_API_KEY, env.LLM_BASE_URL, model || OPENAI_DEFAULT_MODEL);
    }
  }

  if (env.ANTHROPIC_API_KEY) {
    return anthropicAdapter(
      env.ANTHROPIC_API_KEY,
      env.LLM_BASE_URL,
      model || ANTHROPIC_DEFAULT_MODEL,
    );
  }

  return mockAdapter();
};
