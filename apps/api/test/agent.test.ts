import { describe, expect, it } from "vitest";
import type { MessagePart, OutboxMessage } from "@shiguang/shared";
import { runAgent } from "../src/agent/runner";
import type {
  AgentPort,
  DeliveryTarget,
  LlmAdapter,
  LlmTurn,
  RunConclusionPayload,
} from "../src/agent/types";

interface PostedMessage {
  channel: string;
  parts: MessagePart[];
  notified: boolean;
  isFinal: boolean;
}

interface FakePortOptions {
  memoryConflict?: boolean;
  currentMemory?: string;
}

const createFakePort = (options: FakePortOptions = {}) => {
  const posted: PostedMessage[] = [];
  const toolMessages: string[] = [];
  const conclusions: RunConclusionPayload[] = [];
  const target: DeliveryTarget = {
    channel: "chat",
    inTimeline: true,
    notifyToTimeline: true,
  };
  const port: AgentPort = {
    getCompanion: () => ({
      name: "拾光",
      avatar_url: null,
      focus_areas: [],
      quiet_mode: true,
      briefing_time: "07:30",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
    }),
    getSystemMemory: () => ({ instructions: "", memoryIndex: "" }),
    getActiveTasks: () => [],
    getSessionInfo: () => ({
      id: "main",
      kind: "main_chat",
      title: "主对话",
      status: "running",
      source: "user_request",
    }),
    getLineage: () => ({
      turn_id: "turn_1",
      trigger_type: "user_message",
      trigger_source: "chat",
      origin_message_id: "msg_1",
      is_final: true,
    }),
    getDeliveryTarget: () => target,
    getHistory: () => [],
    getTurnInput: () => "查一下那本书",
    appendAssistantMessage: () => {},
    appendToolMessage: (_id, message) => {
      toolMessages.push(message.content);
    },
    appendStep: () => {},
    updateSessionStatus: () => {},
    saveConclusion: (_id, conclusion) => {
      conclusions.push(conclusion);
    },
    postMessage: (input) => {
      posted.push({
        channel: input.channel,
        parts: input.parts,
        notified: input.notified,
        isFinal: input.isFinal,
      });
      return {
        id: "msg_out_1",
        target_channel: input.channel,
        parts: input.parts,
        lineage: input.lineage,
        notified: input.notified,
        dispatch_status: "pending",
        created_at: "2026-12-01T00:00:00.000Z",
      } satisfies OutboxMessage;
    },
    searchCorridor: () => [],
    listMemoryFiles: () => [],
    readMemoryFile: (path) =>
      options.currentMemory
        ? { path, title: "笔记", content_md: options.currentMemory, version: 2 }
        : null,
    writeMemoryFile: (path) =>
      options.memoryConflict
        ? { status: "conflict", path, version: 2, expected_version: 1 }
        : { status: "written", path, version: 3 },
    setFollowUp: () => {},
    createTask: () => ({ id: "task_1", title: "查书", status: "running", summary: "推进中" }),
    spawnTask: async () => {},
    createRoutine: () => {
      throw new Error("createRoutine is not used in this test");
    },
    listTasks: () => [],
    createApproval: () => ({ approvalId: "apv_1" }),
    getApproval: () => null,
    sendApprovedEmail: async () => "sent",
    fetchPage: async () => "",
    searchWeb: async () => "",
  };
  return { port, posted, toolMessages, conclusions };
};

const scriptedLlm = (turns: LlmTurn[]): LlmAdapter => ({
  name: "scripted",
  isMock: false,
  complete: async () =>
    turns.shift() ?? { text: "", toolCalls: [], inputTokens: 0, outputTokens: 0 },
});

const toolTurn = (name: string, args: Record<string, unknown>): LlmTurn => ({
  text: "",
  toolCalls: [{ id: `call_${name}`, name, arguments: args }],
  inputTokens: 0,
  outputTokens: 0,
});

const reportTurn = (report: Record<string, unknown>): LlmTurn => toolTurn("report_result", report);

const conversationProfile = {
  model_tier: "fast" as const,
  cost_tier: "standard" as const,
  context_baseline: "accumulated" as const,
  tool_set: "conversation" as const,
};

describe("agent run loop", () => {
  it("turns several parts into one user visible message", async () => {
    const { port, posted } = createFakePort();
    const llm = scriptedLlm([
      toolTurn("memory_write", { path: "notes/a.md", content_md: "内容" }),
      reportTurn({ kind: "success", summary: "记下了", user_facing_message: "已经记下。" }),
    ]);

    await runAgent({
      llm,
      port,
      sessionId: "main",
      events: [],
      timezone: "Asia/Shanghai",
      profile: conversationProfile,
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]?.parts.map((part) => part.type)).toEqual(["text", "memory_update"]);
    expect(posted[0]?.notified).toBe(true);
  });

  it("hands back the current memory content on conflict and claims no memory update", async () => {
    const { port, posted, toolMessages } = createFakePort({
      memoryConflict: true,
      currentMemory: "# 笔记\n用户刚写的内容",
    });
    const llm = scriptedLlm([
      toolTurn("memory_write", { path: "notes/a.md", content_md: "助手想覆盖的内容" }),
      reportTurn({ kind: "partial", summary: "没能写入" }),
    ]);

    await runAgent({
      llm,
      port,
      sessionId: "main",
      events: [],
      timezone: "Asia/Shanghai",
      profile: conversationProfile,
    });

    expect(toolMessages.join("\n")).toContain("用户刚写的内容");
    const delivered = posted.flatMap((message) => message.parts);
    expect(delivered.some((part) => part.type === "memory_update")).toBe(false);
  });

  it("keeps the conclusion summary mandatory and the user facing message optional", async () => {
    const { port, posted } = createFakePort();
    const llm = scriptedLlm([reportTurn({ kind: "success", summary: "查完了，不必打扰" })]);

    const result = await runAgent({
      llm,
      port,
      sessionId: "main",
      events: [],
      timezone: "Asia/Shanghai",
      profile: conversationProfile,
    });

    expect(result.outcome).toBe("silent");
    expect(result.conclusion?.summary).toBe("查完了，不必打扰");
    expect(result.conclusion?.user_facing_message).toBeUndefined();
    expect(posted).toHaveLength(0);
  });

  it("asks the model again when the summary is missing", async () => {
    const { port, posted, toolMessages } = createFakePort();
    const llm = scriptedLlm([
      toolTurn("report_result", { kind: "success" }),
      reportTurn({ kind: "success", summary: "补上了", user_facing_message: "补上了。" }),
    ]);

    await runAgent({
      llm,
      port,
      sessionId: "main",
      events: [],
      timezone: "Asia/Shanghai",
      profile: conversationProfile,
    });

    expect(toolMessages.join("\n")).toContain("summary 不能为空");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.parts[0]).toEqual({ type: "text", text: "补上了。" });
  });

  it("keeps a task result out of the main timeline when there is no user facing message", async () => {
    const { port, posted } = createFakePort();
    const taskPort: AgentPort = {
      ...port,
      getSessionInfo: () => ({
        id: "task_1",
        kind: "task",
        title: "查书",
        status: "running",
        source: "agent_delegation",
      }),
      getDeliveryTarget: () => ({
        channel: "task:task_1",
        inTimeline: false,
        notifyToTimeline: true,
      }),
    };
    const llm = scriptedLlm([reportTurn({ kind: "success", summary: "只有摘要" })]);

    const result = await runAgent({
      llm,
      port: taskPort,
      sessionId: "task_1",
      events: [],
      timezone: "Asia/Shanghai",
      profile: { ...conversationProfile, context_baseline: "self_contained", tool_set: "task" },
    });

    expect(result.outcome).toBe("silent");
    expect(posted).toHaveLength(0);
  });
});
