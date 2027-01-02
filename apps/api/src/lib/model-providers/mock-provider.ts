import type {
  Api,
  JsonObject,
  Message,
  Model,
  ProviderStreams,
  TextContent,
  ToolCall,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { Env } from "../../env";
import {
  checkPayload,
  emitAssistantTurn,
  emitStreamError,
  extractTextContent,
  isMockEnv,
  ModelError,
} from "./shared";

export const MOCK_PROVIDER_ID = "shiguang-mock";
export const MOCK_MODEL_ID = "mock-1";

const MOCK_DIRECTIVE = /\[mock\]\s*(\{[\s\S]*\})/;
const MOCK_DONE_TEXT = "（模拟模型）已按指令完成全部工具调用。";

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
