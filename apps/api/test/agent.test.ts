import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Api,
  AssistantMessage,
  Model,
  ProviderStreams,
  TextContent,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  createRegistry,
  Harness,
  MemoryStorage,
  ToolResultEntry,
  type ConversationId,
  type Harness as HarnessType,
  type JsonObject,
  type ModelRef,
} from "@earendil-works/pi-durable";
import type {
  MessagePart,
  OutboxMessage,
  Routine,
  RunConclusion,
  SessionKind,
  ToolSet,
} from "@shiguang/shared";
import { describe, expect, it } from "vitest";
import {
  createShiguangExtension,
  ShiguangSessionMetaDoc,
  toolsForSet,
  UserInputEntry,
  type ShiguangHost,
  type ShiguangUserInputData,
} from "../src/agent/pi-extension";
import {
  ANTHROPIC_LIGHT_PROVIDER_ID,
  createShiguangModels,
  MOCK_MODEL_ID,
  MOCK_PROVIDER_ID,
  OPENAI_LIGHT_PROVIDER_ID,
} from "../src/agent/pi-providers";

interface PostedMessage {
  channel: string;
  parts: MessagePart[];
  notified: boolean;
  isFinal: boolean;
  runAnswerId?: string;
}

interface ScriptedStep {
  text?: string;
  toolCall?: { name: string; arguments: JsonObject };
}

const createScriptedProvider = (turns: ScriptedStep[]) => {
  const model: Model<Api> = {
    id: "scripted-1",
    name: "Scripted Test Model",
    api: "shiguang-scripted",
    provider: "scripted",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };

  const streams: ProviderStreams = {
    stream(requestModel, _context, options) {
      const outer = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        await options?.onResponse?.({ status: 200, headers: {} }, requestModel);
        const turn = turns.shift() ?? { text: "done" };
        const content: (TextContent | ToolCall)[] = [];
        if (turn.toolCall) {
          content.push({
            type: "toolCall",
            id: `call_${crypto.randomUUID()}`,
            name: turn.toolCall.name,
            arguments: turn.toolCall.arguments,
          });
        } else {
          content.push({ type: "text", text: turn.text ?? "" });
        }

        const partial: AssistantMessage = {
          role: "assistant",
          content: [],
          api: requestModel.api,
          provider: requestModel.provider,
          model: requestModel.id,
          usage: {
            input: 12,
            output: 8,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "pending",
          timestamp: Date.now(),
        };
        outer.push({ type: "start", partial: { ...partial } });
        const stopReason = turn.toolCall ? "toolUse" : "stop";
        const message: AssistantMessage = { ...partial, content, stopReason };
        outer.push({ type: "done", reason: stopReason, message });
        outer.end(message);
      });
      return outer;
    },
    streamSimple(requestModel, context, options) {
      return this.stream(requestModel, context, options);
    },
  };

  return createProvider({
    id: "scripted",
    name: "Scripted Test Provider",
    auth: {
      apiKey: {
        name: "Scripted Key",
        resolve: async () => ({ auth: { apiKey: "scripted" }, source: "test" }),
      },
    },
    models: [model],
    api: streams,
  });
};

interface HarnessTestOptions {
  scriptedTurns?: ScriptedStep[];
  memoryConflict?: boolean;
  currentMemory?: string;
  sessionKind?: SessionKind;
  toolSet?: ToolSet;
  inTimeline?: boolean;
  notifyToTimeline?: boolean;
}

const createTestHarness = async (options: HarnessTestOptions = {}) => {
  const posted: PostedMessage[] = [];
  const conclusions: RunConclusion[] = [];
  const traces: Array<{ outcome: string; stepsCount: number; tokensUsed: number }> = [];
  const createdRoutines: Routine[] = [];
  const memoryStore = new Map<string, { title: string; content_md: string; version: number }>();
  if (options.currentMemory !== undefined) {
    memoryStore.set("notes/a.md", {
      title: "笔记",
      content_md: options.currentMemory,
      version: 2,
    });
  }

  const harnessRef: { current?: HarnessType } = {};
  const host: ShiguangHost = {
    readImportImage: async () => ({ type: "image/png", data: "AA==" }),
    guard: { check: async () => {}, observe: async () => {}, text: async () => undefined },
    now: () => Date.now(),
    readRunInputs: async (conversationId, firstEntryId, lastEntryId) => {
      if (firstEntryId === undefined || !harnessRef.current) return [];
      const conv = await harnessRef.current.conversation(conversationId, BACKGROUND_CONTEXT);
      if (!conv) return [];
      const page = await conv.entries(
        {
          order: "ascending",
          minEntryId: firstEntryId as never,
          ...(lastEntryId !== undefined ? { maxEntryId: lastEntryId as never } : {}),
        },
        200,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const inputs: ShiguangUserInputData[] = [];
      for (const entry of page.items) {
        if (UserInputEntry.is(entry)) inputs.push(entry.data);
      }
      return inputs;
    },
    getCompanion: async () => ({
      name: "拾光",
      avatar_url: null,
      focus_areas: [],
      quiet_mode: true,
      briefing_time: "07:30",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
    }),
    getSystemMemory: async () => ({ instructions: "", memoryIndex: "" }),
    getActiveTasks: async () => [],
    searchCorridor: async () => [],
    listMemoryFiles: async () =>
      [...memoryStore.entries()].map(([path, file]) => ({
        path,
        title: file.title,
        updated_at: "2026-12-01T00:00:00.000Z",
      })),
    readMemoryFile: async (path) => {
      const existing = memoryStore.get(path);
      return existing ? { path, ...existing } : null;
    },
    peekMemoryFile: async (path) => {
      const existing = memoryStore.get(path);
      return existing ? { path, ...existing } : null;
    },
    writeMemoryFile: async ({ path, contentMd, title }) => {
      if (options.memoryConflict) {
        return {
          status: "conflict",
          path,
          version: memoryStore.get(path)?.version ?? 2,
          expected_version: 1,
        };
      }
      const prev = memoryStore.get(path);
      const version = (prev?.version ?? 0) + 1;
      memoryStore.set(path, { title: title ?? path, content_md: contentMd, version });
      return { status: "written", path, version };
    },
    deleteMemoryFile: async ({ path }) => {
      if (!memoryStore.has(path)) return { status: "missing", path };
      memoryStore.delete(path);
      return { status: "deleted", path };
    },
    setFollowUp: async () => {},
    spawnDelegatedTask: async ({ title }) => ({
      id: "task_1",
      title,
      status: "running",
      summary: "推进中",
    }),
    createRoutine: async (draft) => {
      const routine: Routine = {
        id: `routine_${createdRoutines.length + 1}`,
        title: draft.title,
        prompt: draft.instruction,
        crons:
          draft.times.length > 0
            ? draft.times.map((t) => `0 ${Number(t.split(":")[0])} * * *`)
            : [draft.cronExpr ?? ""],
        times: draft.times,
        timezone: draft.timezone,
        status: "active",
        once: draft.once,
        next_run_at: "2026-12-02T00:13:00.000Z",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      };
      createdRoutines.push(routine);
      return {
        routine,
        scheduleLabel:
          draft.times.length > 0 ? `每天 ${draft.times.join("、")}` : (draft.cronExpr ?? ""),
        nextRuns: ["2026-12-02T00:13:00.000Z"],
      };
    },
    listTasks: async () => [],
    searchWeb: async () => "",
    fetchPage: async () => "",
    createApprovalIfAbsent: async () => false,
    getApproval: async () => null,
    resolveApprovalRecord: async () => {},
    sendApprovedEmail: async ({ to, subject, body }) => ({
      ok: true,
      detail: "已发送",
      result: { ok: true, detail: "已发送", to, subject, body, sent_at: Date.now() },
    }),
    postOutboxMessage: async (input) => {
      posted.push(input);
      return {
        id: `msg_out_${posted.length}`,
        target_channel: input.channel,
        parts: input.parts,
        lineage: input.lineage,
        notified: input.notified,
        dispatch_status: "pending",
        created_at: "2026-12-01T00:00:00.000Z",
      } satisfies OutboxMessage;
    },
    updateOutboxApprovalStatus: async () => {},
    updateSessionStatus: async () => {},
    saveTaskConclusion: async (_sessionId, conclusion) => {
      conclusions.push(conclusion);
    },
    syncTaskParts: async () => {},
    recordRunTrace: async (trace) => {
      traces.push({
        outcome: trace.outcome,
        stepsCount: trace.stepsCount,
        tokensUsed: trace.tokensUsed,
      });
    },
    saveBriefingFromDreaming: async () => {},
    advanceDreamingWatermark: async () => {},
    notifyDreamingCompleted: async () => {},
  };

  const models = createShiguangModels();
  let modelRef: ModelRef = { provider: MOCK_PROVIDER_ID, modelId: MOCK_MODEL_ID };
  if (options.scriptedTurns) {
    models.setProvider(createScriptedProvider(options.scriptedTurns));
    modelRef = { provider: "scripted", modelId: "scripted-1" };
  }

  const extension = createShiguangExtension(host);
  const registry = createRegistry();
  registry.install(extension);

  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      settings: () => ({ toolExecution: "sequential" }),
    },
    BACKGROUND_CONTEXT,
  );
  harnessRef.current = harness;

  const sessionKind = options.sessionKind ?? "main_chat";
  const toolSet = options.toolSet ?? (sessionKind === "task" ? "task" : "conversation");
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: modelRef,
        tools: toolsForSet(toolSet, extension.tools ?? []),
      },
      init: async (tx, convId) => {
        const meta = await tx.doc(ShiguangSessionMetaDoc, convId);
        meta.sessionId = sessionKind === "task" ? "task_1" : "main";
        meta.kind = sessionKind;
        meta.source = sessionKind === "task" ? "agent_delegation" : "user_request";
        meta.title = sessionKind === "task" ? "查书" : "主对话";
        meta.channel = sessionKind === "task" ? "task:task_1" : "chat";
        meta.inTimeline = options.inTimeline ?? sessionKind === "main_chat";
        meta.notifyToTimeline = options.notifyToTimeline ?? true;
        meta.turnId = "turn_1";
        meta.triggerType = sessionKind === "task" ? "background_task" : "user_message";
        meta.triggerSource = sessionKind === "task" ? "agent_delegation" : "chat";
        meta.originMessageId = "msg_1";
        meta.sourceThreadIds = [];
        meta.toolSet = toolSet;
      },
    },
    BACKGROUND_CONTEXT,
  );

  const runPrompt = async (content: string) => {
    const inputData: ShiguangUserInputData = {
      message_id: `msg_${crypto.randomUUID()}`,
      display: content,
      turn_id: "turn_1",
      trigger_type: sessionKind === "task" ? "background_task" : "user_message",
      trigger_source: sessionKind === "task" ? "agent_delegation" : "chat",
      origin_message_id: "msg_1",
      source_thread_ids: [],
      created_at: Date.now(),
    };
    const sub = await conv.submit(
      {
        type: "input",
        content,
        entry: { kind: UserInputEntry.kind, data: inputData },
      },
      BACKGROUND_CONTEXT,
    );
    await sub.wait(BACKGROUND_CONTEXT);
    await harness.waitForIdle(BACKGROUND_CONTEXT);
  };

  const readToolOutputs = async (convId: ConversationId = conv.id): Promise<string[]> => {
    const target = await harness.conversation(convId, BACKGROUND_CONTEXT);
    if (!target) return [];
    const page = await target.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT);
    const texts: string[] = [];
    for (const entry of page.items) {
      if (!ToolResultEntry.is(entry)) continue;
      const msg = entry.model?.[0] as ToolResultMessage | undefined;
      if (!msg) continue;
      const text = msg.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      texts.push(text);
    }
    return texts;
  };

  return {
    harness,
    conv,
    posted,
    conclusions,
    traces,
    createdRoutines,
    runPrompt,
    readToolOutputs,
  };
};

describe("ShiguangExtension runtime loop", () => {
  it("merges multiple parts from one run into one OutboxMessage", async () => {
    const env = await createTestHarness({
      scriptedTurns: [
        {
          toolCall: {
            name: "memory_write",
            arguments: { path: "notes/a.md", content_md: "内容 A" },
          },
        },
        {
          toolCall: {
            name: "memory_write",
            arguments: { path: "notes/b.md", content_md: "内容 B" },
          },
        },
        {
          toolCall: {
            name: "report_result",
            arguments: {
              kind: "success",
              summary: "记下了",
              user_facing_message: "已经记下。",
            },
          },
        },
      ],
    });
    try {
      await env.runPrompt("帮我记一下 A 和 B");

      expect(env.posted).toHaveLength(1);
      expect(env.posted[0]?.parts).toEqual([
        { type: "text", text: "已经记下。" },
        { type: "memory_update", paths: ["notes/a.md", "notes/b.md"] },
      ]);
      expect(env.posted[0]?.notified).toBe(true);
    } finally {
      await env.harness.close(BACKGROUND_CONTEXT);
    }
  });

  it("returns current content on memory conflict without emitting memory_update", async () => {
    const env = await createTestHarness({
      memoryConflict: true,
      currentMemory: "# 笔记\n用户刚写的内容",
      scriptedTurns: [
        {
          toolCall: {
            name: "memory_write",
            arguments: { path: "notes/a.md", content_md: "助手想覆盖的内容" },
          },
        },
        {
          toolCall: {
            name: "report_result",
            arguments: { kind: "partial", summary: "没能写入" },
          },
        },
      ],
    });
    try {
      await env.runPrompt("更新笔记");

      const toolOutputs = await env.readToolOutputs();
      expect(toolOutputs.join("\n")).toContain("用户刚写的内容");
      const allParts = env.posted.flatMap((message) => message.parts);
      expect(allParts.some((part) => part.type === "memory_update")).toBe(false);
    } finally {
      await env.harness.close(BACKGROUND_CONTEXT);
    }
  });

  it("requires summary in report_result and keeps silent runs out of outbox", async () => {
    const env = await createTestHarness({
      scriptedTurns: [
        { toolCall: { name: "report_result", arguments: { kind: "success" } } },
        {
          toolCall: {
            name: "report_result",
            arguments: { kind: "success", summary: "查完了，不必打扰" },
          },
        },
      ],
    });
    try {
      await env.runPrompt("检查一下");

      const toolOutputs = await env.readToolOutputs();
      expect(toolOutputs.join("\n")).toContain("summary 不能为空");
      expect(env.traces[0]?.outcome).toBe("silent");
      expect(env.posted).toHaveLength(0);
    } finally {
      await env.harness.close(BACKGROUND_CONTEXT);
    }
  });

  it("keeps a silent background task out of the main timeline while saving its conclusion", async () => {
    const env = await createTestHarness({
      sessionKind: "task",
      toolSet: "task",
      inTimeline: false,
      notifyToTimeline: true,
      scriptedTurns: [
        {
          toolCall: { name: "report_result", arguments: { kind: "success", summary: "只有摘要" } },
        },
      ],
    });
    try {
      await env.runPrompt("后台查书");

      expect(env.traces[0]?.outcome).toBe("silent");
      expect(env.conclusions).toEqual([{ kind: "success", summary: "只有摘要" }]);
      expect(env.posted).toHaveLength(0);
    } finally {
      await env.harness.close(BACKGROUND_CONTEXT);
    }
  });

  it("enforces two-phase create_routine preview before confirmed creation", async () => {
    const env = await createTestHarness({
      sessionKind: "routine_setup",
      toolSet: "routine_setup",
      scriptedTurns: [
        {
          toolCall: {
            name: "create_routine",
            arguments: {
              title: "早安提醒",
              instruction: "汇总今天日程",
              times: ["08:30"],
            },
          },
        },
        {
          toolCall: {
            name: "create_routine",
            arguments: {
              title: "早安提醒",
              instruction: "汇总今天日程",
              times: ["08:30"],
              confirm: true,
            },
          },
        },
        {
          toolCall: {
            name: "report_result",
            arguments: {
              kind: "success",
              summary: "已设定早安提醒",
              user_facing_message: "已经设置好每天 08:30 的早安提醒。",
            },
          },
        },
      ],
    });
    try {
      await env.runPrompt("每天早上 8:30 提醒我");

      const toolOutputs = await env.readToolOutputs();
      expect(toolOutputs[0]).toContain("待确认的周期安排");
      expect(toolOutputs[1]).toContain("已创建周期任务「早安提醒」");
      expect(env.createdRoutines).toHaveLength(1);
      expect(env.createdRoutines[0]?.times).toEqual(["08:30"]);
    } finally {
      await env.harness.close(BACKGROUND_CONTEXT);
    }
  });
});

describe("pure-fetch pi-ai providers", () => {
  it("dispatches shiguang-anthropic requests over fetch with collapsed system prompts", async () => {
    const models = createShiguangModels({
      ANTHROPIC_API_KEY: "test-anthropic-key",
      LLM_BASE_URL: "https://anthropic.example.test",
    });
    const model = models.getModel(ANTHROPIC_LIGHT_PROVIDER_ID, "claude-sonnet-5-5");
    expect(model).toBeDefined();

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const capturedSystems: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (this: unknown, input, init) {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return (async () => {
        capturedUrl = String(input);
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedSystems.push(capturedBody.system);
        return new Response(
          JSON.stringify({
            id: "msg_anth_1",
            model: "claude-sonnet-5-5",
            content: [
              { type: "text", text: "收到。" },
              { type: "tool_use", id: "call_1", name: "memory_list", input: {} },
            ],
            usage: {
              input_tokens: 15,
              output_tokens: 9,
              cache_read_input_tokens: 3,
              cache_creation_input_tokens: 4,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      })();
    } as typeof fetch;

    try {
      const context = {
        messages: [
          {
            role: "system" as const,
            content: "",
            sections: {
              shiguang_core: "主系统规则",
              shiguang_context: "运行时补充约束",
            },
            timestamp: 0,
          },
          { role: "user" as const, content: "先记住一条偏好", timestamp: 1 },
          { role: "user" as const, content: "列出记忆", timestamp: 3 },
        ],
      };
      const msg = await models.completeSimple(model!, context);
      const firstSystem = capturedSystems[0];
      await models.completeSimple(model!, context);

      expect(capturedUrl).toBe("https://anthropic.example.test/v1/messages");
      expect(capturedSystems).toHaveLength(2);
      expect(capturedSystems[1]).toEqual(firstSystem);
      expect(capturedHeaders["x-api-key"]).toBe("test-anthropic-key");
      expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
      expect(capturedBody.system).toEqual([
        { type: "text", text: "主系统规则", cache_control: { type: "ephemeral" } },
        { type: "text", text: "运行时补充约束" },
      ]);
      expect(msg.stopReason).toBe("toolUse");
      expect(msg.usage.input).toBe(15);
      expect(msg.usage.output).toBe(9);
      expect(msg.usage.cacheRead).toBe(3);
      expect(msg.usage.cacheWrite).toBe(4);
      expect(msg.usage.totalTokens).toBe(31);
      expect(msg.content).toEqual([
        { type: "text", text: "收到。" },
        { type: "toolCall", id: "call_1", name: "memory_list", arguments: {} },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("maps provider failures to safe markers and preserves error usage", async () => {
    const cases = [
      { status: 401, detail: "unauthorized", marker: "billing" },
      { status: 402, detail: "payment required", marker: "billing" },
      { status: 403, detail: "forbidden", marker: "billing" },
      { status: 400, detail: "insufficient quota", marker: "billing" },
      { status: 429, detail: "too many requests", marker: "rate limit" },
      { status: 503, detail: "upstream unavailable", marker: "server error" },
    ] as const;

    const origFetch = globalThis.fetch;
    try {
      for (const testCase of cases) {
        const models = createShiguangModels({
          ANTHROPIC_API_KEY: "test-anthropic-key",
          LLM_BASE_URL: "https://anthropic.example.test",
        });
        const model = models.getModel(ANTHROPIC_LIGHT_PROVIDER_ID, "claude-sonnet-5-5");
        expect(model).toBeDefined();
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              error: { message: testCase.detail },
              usage: {
                input_tokens: 11,
                output_tokens: 5,
                cache_read_input_tokens: 2,
                cache_creation_input_tokens: 3,
              },
            }),
            { status: testCase.status, headers: { "content-type": "application/json" } },
          )) as typeof fetch;

        const message = await models.completeSimple(model!, {
          systemPrompt: "系统规则",
          messages: [{ role: "user", content: "请求", timestamp: 1 }],
        });

        expect(message.stopReason).toBe("error");
        expect(message.errorMessage).toBe(testCase.marker);
        expect(message.usage).toMatchObject({
          input: 11,
          output: 5,
          cacheRead: 2,
          cacheWrite: 3,
          totalTokens: 21,
        });
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("preserves usage when a successful provider response has no content", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          content: [],
          usage: { input_tokens: 8, output_tokens: 1, cache_creation_input_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    try {
      const models = createShiguangModels({
        ANTHROPIC_API_KEY: "test-anthropic-key",
        LLM_BASE_URL: "https://anthropic.example.test",
      });
      const model = models.getModel(ANTHROPIC_LIGHT_PROVIDER_ID, "claude-sonnet-5-5");
      const message = await models.completeSimple(model!, {
        systemPrompt: "系统规则",
        messages: [{ role: "user", content: "请求", timestamp: 1 }],
      });

      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toBe("invalid response");
      expect(message.usage).toMatchObject({
        input: 8,
        output: 1,
        cacheWrite: 2,
        totalTokens: 11,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("dispatches shiguang-openai requests over fetch and parses tool calls and usage", async () => {
    const models = createShiguangModels({
      LLM_API_KEY: "test-openai-key",
      LLM_BASE_URL: "https://openai.example.test/v1",
    });
    const model = models.getModel(OPENAI_LIGHT_PROVIDER_ID, "gpt-4.1-mini");
    expect(model).toBeDefined();

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: { model?: string; messages?: Array<{ role: string; content: string }> } = {};
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (this: unknown, input, init) {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return (async () => {
        capturedUrl = String(input);
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
        return new Response(
          JSON.stringify({
            id: "chatcmpl_1",
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: "好的。",
                  tool_calls: [
                    {
                      id: "tc_1",
                      function: { name: "corridor_search", arguments: '{"query":"体检"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 21, completion_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      })();
    } as typeof fetch;

    try {
      const msg = await models.completeSimple(model!, {
        systemPrompt: "你是拾光",
        messages: [{ role: "user", content: "搜一下体检记录", timestamp: 1 }],
      });

      expect(capturedUrl).toBe("https://openai.example.test/v1/chat/completions");
      expect(capturedHeaders.authorization).toBe("Bearer test-openai-key");
      expect(capturedBody.model).toBe("gpt-4.1-mini");
      expect(capturedBody.messages?.[0]).toEqual({ role: "system", content: "你是拾光" });
      expect(msg.stopReason).toBe("toolUse");
      expect(msg.usage.input).toBe(21);
      expect(msg.usage.output).toBe(7);
      expect(msg.content).toEqual([
        { type: "text", text: "好的。" },
        { type: "toolCall", id: "tc_1", name: "corridor_search", arguments: { query: "体检" } },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
