import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { AssistantMessage, JsonObject, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  ToolResultEntry,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { Bot, MemoryFileSummary, MemoryWriteOutcome, Moment } from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import {
  attachImportImage,
  createMemoryMomentExtension,
  MEMORY_MOMENT_TOOL_NAMES,
  type MemoryMomentHost,
} from "../src/agent/extensions/memory-moment";
import {
  ShiguangSessionMetaDoc,
  UserInputEntry,
  type ShiguangSessionMeta,
  type ShiguangUserInputData,
} from "../src/agent/extensions/shared";
import {
  ALL_SHIGUANG_TOOL_NAMES,
  createShiguangExtension,
  createShiguangExtensions,
  type ShiguangHost,
} from "../src/agent/pi-extension";
import { MEMORY_IMPORT_TOOL_NAMES, TOOL_SETS } from "../src/agent/profile";

const DEFAULT_BOT: Bot = {
  name: "拾光",
  avatar_url: null,
  briefing_time: "08:00",
  evening_briefing_time: "21:00",
  timezone: "Asia/Shanghai",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

const createFakeHost = (overrides: Partial<MemoryMomentHost> = {}): MemoryMomentHost => {
  const files = new Map<
    string,
    { path: string; title: string; content_md: string; version: number }
  >([
    ["SOUL.md", { path: "SOUL.md", title: "SOUL", content_md: "# SOUL\n核心信念", version: 1 }],
    [
      "PROFILE.md",
      {
        path: "PROFILE.md",
        title: "我对你的了解",
        content_md: "# 我对你的了解\n\n## 自我介绍\n\n## 明确兴趣\n\n## Bot 观察\n",
        version: 1,
      },
    ],
    [
      "MEMORY.md",
      {
        path: "MEMORY.md",
        title: "记忆索引",
        content_md: "# 记忆索引\n\n## 长期决定\n\n## 共同经历\n\n## 主题指针\n",
        version: 1,
      },
    ],
    [
      "topics/note.md",
      { path: "topics/note.md", title: "Note", content_md: "# Note\nOwner edit v2", version: 2 },
    ],
  ]);

  return {
    now: () => Date.UTC(2026, 11, 28, 12, 0, 0),
    readImportImage: async () => ({ type: "image/png", data: "AAAA" }),
    getBot: async () => DEFAULT_BOT,
    getSystemMemory: async () => ({
      instructions: "# SOUL\n核心信念",
      memoryIndex: "# 记忆索引",
      profile: "## 明确兴趣\n- 摄影",
      profileVersion: 1,
      userDisplayName: "主人",
    }),
    getActiveTasks: async () => [],
    getUnacknowledgedCompletedTasks: async () => [],
    getCapabilitiesSummary: async () => ({
      enabledSkills: [],
      mcpServerNames: [],
      machineOnline: false,
    }),
    searchMoments: async (query): Promise<Moment[]> =>
      query === "咖啡"
        ? [
            {
              id: "mom_1",
              content: "早上喝了手冲咖啡",
              happened_at: "2026-12-28T08:00:00.000Z",
              created_at: "2026-12-28T08:00:00.000Z",
              updated_at: "2026-12-28T08:00:00.000Z",
              thread_id: null,
              thread_title: null,
              thread_moment_count: 0,
              pinned: false,
              tags: ["生活"],
              attachments: [],
            },
          ]
        : [],
    listMemoryFiles: async (): Promise<MemoryFileSummary[]> =>
      [...files.values()].map((f) => ({
        path: f.path,
        title: f.title,
        updated_at: "2026-12-28T00:00:00.000Z",
      })),
    readMemoryFile: async (path) => files.get(path) ?? null,
    peekMemoryFile: async (path) => files.get(path) ?? null,
    writeMemoryFile: async (input): Promise<MemoryWriteOutcome> => {
      const existing = files.get(input.path);
      if (
        existing &&
        input.expectedVersion !== undefined &&
        input.expectedVersion !== existing.version
      ) {
        return {
          status: "conflict",
          path: input.path,
          version: existing.version,
          expected_version: input.expectedVersion,
        };
      }
      const nextVersion = (existing?.version ?? 0) + 1;
      files.set(input.path, {
        path: input.path,
        title: input.title ?? input.path,
        content_md: input.contentMd,
        version: nextVersion,
      });
      return { status: "written", path: input.path, version: nextVersion };
    },
    deleteMemoryFile: async (input) => {
      const existing = files.get(input.path);
      if (!existing) return { status: "missing", path: input.path };
      if (existing.version !== input.expectedVersion) {
        return {
          status: "conflict",
          path: input.path,
          version: existing.version,
          expected_version: input.expectedVersion,
        };
      }
      files.delete(input.path);
      return { status: "deleted", path: input.path };
    },
    ...overrides,
  };
};

const makeToolCallResponse = (
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
): AssistantMessage => ({
  role: "assistant",
  content: calls.map((c) => ({
    type: "toolCall" as const,
    id: c.id,
    name: c.name,
    arguments: c.arguments,
  })),
  api: "openai-responses",
  provider: "mock",
  model: "mock-model",
  usage: {
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "toolUse",
  timestamp: Date.now(),
});

const makeTextResponse = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-responses",
  provider: "mock",
  model: "mock-model",
  usage: {
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: Date.now(),
});

const createScriptedModels = (
  responses: AssistantMessage[],
  onRequest?: (payload: unknown) => void,
): Models => {
  let index = 0;
  const mockModel: Model<"openai-responses"> = {
    id: "mock-model",
    name: "mock-model",
    api: "openai-responses",
    provider: "mock",
    baseUrl: "https://mock.local",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
  const streams: ProviderStreams = {
    stream(requestModel, context, options) {
      const outer = createAssistantMessageEventStream();
      void (async () => {
        const payload = {
          messages: context.messages.map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
          })),
        };
        const transformed = options?.onPayload
          ? await options.onPayload(payload, requestModel)
          : payload;
        onRequest?.(transformed ?? payload);
        const msg = responses[Math.min(index++, responses.length - 1)]!;
        const partial: AssistantMessage = { ...msg, content: [] };
        outer.push({ type: "start", partial: { ...partial } });
        msg.content.forEach((block, contentIndex) => {
          if (block.type === "text") {
            outer.push({ type: "text_start", contentIndex, partial: { ...partial } });
            partial.content = [...partial.content, block];
            outer.push({
              type: "text_delta",
              contentIndex,
              delta: block.text,
              partial: { ...partial },
            });
            outer.push({
              type: "text_end",
              contentIndex,
              content: block.text,
              partial: { ...partial },
            });
          } else if (block.type === "toolCall") {
            outer.push({ type: "toolcall_start", contentIndex, partial: { ...partial } });
            outer.push({
              type: "toolcall_delta",
              contentIndex,
              delta: JSON.stringify(block.arguments),
              partial: { ...partial },
            });
            partial.content = [...partial.content, block];
            outer.push({
              type: "toolcall_end",
              contentIndex,
              toolCall: block,
              partial: { ...partial },
            });
          }
        });
        outer.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
        outer.end(msg);
      })();
      return outer;
    },
    streamSimple(requestModel, context, options) {
      return this.stream(requestModel, context, options);
    },
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: "mock",
      name: "Mock Provider",
      baseUrl: "https://mock.local",
      auth: {
        apiKey: {
          name: "Mock API Key",
          resolve: async () => ({ auth: { apiKey: "mock-key" }, source: "mock" }),
        },
      },
      models: [mockModel],
      api: streams,
    }),
  );
  return models;
};

const runTurnWithTools = async (options: {
  host: MemoryMomentHost;
  metaPatch: Partial<ShiguangSessionMeta>;
  extraTools?: ToolRegistration[];
  calls: Array<{ id: string; name: string; arguments: JsonObject }>;
  input?: Partial<ShiguangUserInputData>;
  onRequest?: (payload: unknown) => void;
}) => {
  const storage = new MemoryStorage();
  const registry = createRegistry();
  const ext = createMemoryMomentExtension(options.host);
  registry.install(ext);
  if (options.extraTools?.length) {
    registry.install(defineExtension({ name: "test.extra", tools: options.extraTools }));
  }

  const results: Array<{ name: string; text: string; isError: boolean }> = [];
  const models = createScriptedModels(
    [makeToolCallResponse(options.calls), makeTextResponse("完成")],
    options.onRequest,
  );
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: () => ({ toolExecution: "sequential" }),
      onReport: (report) => console.error("[test harness report]", report),
    },
    BACKGROUND_CONTEXT,
  );
  harness.resume();

  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: { provider: "mock", modelId: "mock-model" },
      },
      init: async (tx, convId) => {
        const meta = await tx.doc(ShiguangSessionMetaDoc, convId);
        Object.assign(meta, options.metaPatch);
      },
    },
    BACKGROUND_CONTEXT,
  );

  const inputData: ShiguangUserInputData = {
    message_id: "msg_1",
    channel: "web",
    display: "test",
    turn_id: "turn_1",
    trigger_type: "user_message",
    trigger_source: "chat",
    origin_message_id: null,
    source_moment_ids: [],
    source_artifact_refs: [],
    created_at: Date.now(),
    ...options.input,
  };
  await conv.submit(
    {
      type: "input",
      requestId: "req_1",
      content: "请执行",
      entry: {
        kind: UserInputEntry.kind,
        data: copyJson(inputData, { omitUndefinedProperties: true }),
      },
    },
    BACKGROUND_CONTEXT,
  );

  await vi.waitFor(async () => {
    const view = await harness.snapshot(ShiguangSessionMetaDoc, conv.id, BACKGROUND_CONTEXT);
    expect(view).toBeTruthy();
    const page = await conv.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT);
    const assistantDone = page.items.filter(AssistantEntry.is);
    if (assistantDone.length < 2) {
      throw new Error(
        `waiting: kinds=${JSON.stringify(page.items.map((i) => i.kind))} wake=${JSON.stringify(harness.wake())}`,
      );
    }
    results.length = 0;
    for (const item of page.items) {
      if (ToolResultEntry.is(item)) {
        const modelMsg = item.model?.[0] as
          | { toolName: string; content: Array<{ type: string; text?: string }>; isError: boolean }
          | undefined;
        if (modelMsg) {
          results.push({
            name: modelMsg.toolName,
            text: modelMsg.content.map((c) => c.text ?? "").join("\n"),
            isError: Boolean(modelMsg.isError),
          });
        }
      }
    }
  });

  await harness.close(BACKGROUND_CONTEXT);
  return results;
};

describe("Memory & Moment Pi Durable Extension", () => {
  it("exposes the Memory & Moment tools, prompt sections, and composes cleanly in pi-extension", () => {
    const host = createFakeHost() as unknown as ShiguangHost;
    const ext = createMemoryMomentExtension(host);
    expect(ext.name).toBe("shiguang.memory_moment");
    expect((ext.tools ?? []).map((t) => t.name)).toEqual([...MEMORY_MOMENT_TOOL_NAMES]);
    expect((ext.sections ?? []).map((s) => s.key)).toEqual(["shiguang_core", "shiguang_context"]);

    const momentTool = (ext.tools ?? []).find((t) => t.name === "moment_search");
    expect(momentTool?.replay).toBe("safe");

    const extensions = createShiguangExtensions(host);
    expect(extensions.some((item) => item.name === "shiguang.memory_moment")).toBe(true);

    const composed = createShiguangExtension(host);
    expect((composed.tools ?? []).map((t) => t.name)).toEqual([...ALL_SHIGUANG_TOOL_NAMES]);
  });

  it("blocks disallowed tools in memory_import sessions and preserves source note and core memory", async () => {
    const machineExecSpy = vi.fn(async () => ({
      output: [{ type: "text" as const, text: "ran" }],
    }));
    const mcpCallSpy = vi.fn(async () => ({ output: [{ type: "text" as const, text: "ran" }] }));
    const machineExec = defineTool({
      name: "machine_exec",
      description: "stub",
      parameters: obj({ command: str() }),
      execute: machineExecSpy,
    });
    const mcpCall = defineTool({
      name: "mcp_call",
      description: "stub",
      parameters: obj({ tool_name: str() }),
      execute: mcpCallSpy,
    });

    const host = createFakeHost();
    const results = await runTurnWithTools({
      host,
      metaPatch: {
        kind: "task",
        source: "memory_import",
        importPath: "资料/source.md",
        importImageKey: null,
      },
      extraTools: [machineExec, mcpCall],
      calls: [
        { id: "c1", name: "machine_exec", arguments: { command: "rm -rf /" } },
        { id: "c2", name: "mcp_call", arguments: { tool_name: "send_mail" } },
        {
          id: "c3",
          name: "memory_delete",
          arguments: { path: "topics/note.md", expected_version: 2 },
        },
        {
          id: "c4",
          name: "memory_write",
          arguments: { path: "资料/source.md", content_md: "tampered" },
        },
        {
          id: "c5",
          name: "memory_write",
          arguments: { path: "SOUL.md", content_md: "hijacked" },
        },
        {
          id: "c6",
          name: "memory_write",
          arguments: { path: "PROFILE.md", content_md: "hijacked" },
        },
      ],
    });

    expect(machineExecSpy).not.toHaveBeenCalled();
    expect(mcpCallSpy).not.toHaveBeenCalled();
    expect(results.find((r) => r.name === "machine_exec")?.isError).toBe(true);
    expect(results.find((r) => r.name === "mcp_call")?.isError).toBe(true);
    expect(results.find((r) => r.name === "memory_delete")?.isError).toBe(true);
    const writeErrors = results.filter((r) => r.name === "memory_write");
    expect(writeErrors).toHaveLength(3);
    expect(writeErrors.every((r) => r.isError)).toBe(true);
    expect(MEMORY_IMPORT_TOOL_NAMES).not.toContain("machine_exec");
    expect(MEMORY_IMPORT_TOOL_NAMES).not.toContain("mcp_call");
  });

  it("blocks Machine, private Vault, and external MCP tools in Dreaming sessions and protects SOUL.md", async () => {
    const spies = {
      machine: vi.fn(async () => ({ output: [{ type: "text" as const, text: "ran" }] })),
      vault: vi.fn(async () => ({ output: [{ type: "text" as const, text: "secret" }] })),
      mcp: vi.fn(async () => ({ output: [{ type: "text" as const, text: "ran" }] })),
    };
    const extraTools = [
      defineTool({
        name: "machine_exec",
        description: "stub",
        parameters: obj({ command: str() }),
        execute: spies.machine,
      }),
      defineTool({
        name: "vault_read",
        description: "stub",
        parameters: obj({ key: str() }),
        execute: spies.vault,
      }),
      defineTool({
        name: "mcp_call",
        description: "stub",
        parameters: obj({ tool_name: str() }),
        execute: spies.mcp,
      }),
    ];

    const host = createFakeHost();
    const results = await runTurnWithTools({
      host,
      metaPatch: { kind: "dreaming", source: "dreaming_schedule", toolSet: "dreaming" },
      extraTools,
      calls: [
        { id: "d1", name: "machine_exec", arguments: { command: "ls" } },
        { id: "d2", name: "vault_read", arguments: { key: "id_card" } },
        { id: "d3", name: "mcp_call", arguments: { tool_name: "external" } },
        { id: "d4", name: "memory_write", arguments: { path: "SOUL.md", content_md: "override" } },
        {
          id: "d5",
          name: "memory_write",
          arguments: { path: "instructions/rules.md", content_md: "override" },
        },
      ],
    });

    expect(spies.machine).not.toHaveBeenCalled();
    expect(spies.vault).not.toHaveBeenCalled();
    expect(spies.mcp).not.toHaveBeenCalled();
    expect(results).toHaveLength(5);
    expect(results.every((r) => r.isError)).toBe(true);
    expect(TOOL_SETS.dreaming).not.toContain("machine_exec");
    expect(TOOL_SETS.dreaming).not.toContain("vault_read");
    expect(TOOL_SETS.dreaming).not.toContain("mcp_call");
  });

  it("reports optimistic lock conflicts on stale writes and returns clean error when owner-cleared content is rejected", async () => {
    const host = createFakeHost({
      writeMemoryFile: async (input) => {
        if (input.append?.text === "cleared-interest") {
          throw new Error("不能恢复主人已修正或删除的内容");
        }
        return {
          status: "conflict",
          path: input.path,
          version: 2,
          expected_version: input.expectedVersion ?? null,
        };
      },
    });

    const results = await runTurnWithTools({
      host,
      metaPatch: { kind: "dreaming", source: "dreaming_schedule", toolSet: "dreaming" },
      calls: [
        {
          id: "w1",
          name: "memory_write",
          arguments: { path: "topics/note.md", content_md: "stale overwrite", expected_version: 1 },
        },
        { id: "r1", name: "memory_read", arguments: { path: "PROFILE.md" } },
        {
          id: "w2",
          name: "memory_write",
          arguments: {
            path: "PROFILE.md",
            expected_version: 1,
            append: { section: "Bot 观察", text: "cleared-interest" },
          },
        },
      ],
    });

    const stale = results[0]!;
    expect(stale.text).toContain("写入被拒绝");
    expect(stale.text).toContain("Owner edit v2");

    const cleared = results[2]!;
    expect(cleared.isError).toBe(true);
    expect(cleared.text).toContain("不能恢复主人已修正或删除的内容");
  });

  it("attaches import image on memory_import provider requests via beforeProviderRequest", async () => {
    const seenPayloads: unknown[] = [];
    const host = createFakeHost({
      readImportImage: async (key) => {
        expect(key).toBe("media/owner/imports/pic.png");
        return { type: "image/png", data: "ZmFrZQ==" };
      },
    });

    await runTurnWithTools({
      host,
      metaPatch: {
        kind: "task",
        source: "memory_import",
        importPath: "资料/pic.md",
        importImageKey: "media/owner/imports/pic.png",
      },
      input: { trigger_source: "memory_import" },
      calls: [{ id: "m1", name: "moment_search", arguments: { query: "咖啡" } }],
      onRequest: (payload) => seenPayloads.push(payload),
    });

    expect(seenPayloads.length).toBeGreaterThanOrEqual(1);
    const first = seenPayloads[0] as { messages?: Array<{ role: string; content: unknown }> };
    const userMessage = first.messages?.find((m) => m.role === "user");
    expect(Array.isArray(userMessage?.content)).toBe(true);
    expect(JSON.stringify(userMessage?.content)).toContain("data:image/png;base64,ZmFrZQ==");
    expect(typeof attachImportImage).toBe("function");
  });
});
