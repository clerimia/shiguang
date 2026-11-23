import type { BriefingPayload } from "@shiguang/shared";
import { buildSystemPrompt } from "./prompts";
import { AGENT_TOOLS, executeTool } from "./tools";
import {
  targetChannelFor,
  type AgentEvent,
  type AgentMessage,
  type AgentPort,
  type LlmAdapter,
  type ToolCall,
} from "./types";

export type RunOutcome = "sent" | "silent" | "deferred" | "failed";

export interface RunAgentOptions {
  llm: LlmAdapter;
  port: AgentPort;
  sessionId: string;
  events: AgentEvent[];
  timezone: string;
  now?: number;
  maxSteps?: number;
}

export interface RunAgentResult {
  outcome: RunOutcome;
  tokensUsed: number;
  error?: string;
}

const readString = (value: unknown): string => (typeof value === "string" ? value : "");

interface HandoffPayload {
  root: { content: string; created_at: string };
  replies: Array<{ content: string; created_at: string }>;
  neighbors: Array<{ content: string; created_at: string; root_id: string | null }>;
}

const formatHandoffContext = (payload: Record<string, unknown>): string => {
  const bundles = Array.isArray(payload.handoff) ? (payload.handoff as HandoffPayload[]) : [];
  return bundles
    .map((bundle, index) => {
      const replies = bundle.replies
        .map((reply) => `  - ${reply.created_at} ${reply.content}`)
        .join("\n");
      const neighbors = bundle.neighbors
        .map((neighbor) => `  - ${neighbor.created_at} ${neighbor.content}`)
        .join("\n");
      return [
        `【线索 ${index + 1} · ${bundle.root.created_at}】`,
        bundle.root.content,
        replies ? `  线程回复：\n${replies}` : "",
        neighbors ? `  前后邻近切片：\n${neighbors}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
};

export const runAgent = async (options: RunAgentOptions): Promise<RunAgentResult> => {
  const { llm, port, sessionId, events, timezone } = options;
  const now = options.now ?? Date.now();
  const maxSteps = options.maxSteps ?? 6;
  const session = port.getSessionInfo(sessionId);
  if (!session) {
    return { outcome: "failed", tokensUsed: 0, error: `session 不存在：${sessionId}` };
  }

  const targetChannel = targetChannelFor(session);
  const sourceThreadIds = events.flatMap((event) =>
    Array.isArray(event.payload.handoff_root_ids)
      ? (event.payload.handoff_root_ids as string[])
      : [],
  );
  const companion = port.getCompanion();
  const { instructions, memoryIndex } = port.getSystemMemory();
  const system = buildSystemPrompt({
    companion,
    instructions,
    memoryIndex,
    activeTasks: port.getActiveTasks(),
    session,
    events,
    now,
    timezone,
  });

  const history: AgentMessage[] = port.getHistory(sessionId, 48);
  for (const event of events) {
    if (event.type !== "handoff") continue;
    const context = formatHandoffContext(event.payload);
    if (context) {
      history.push({
        role: "user",
        content: `以下是用户本次移交的时光回廊完整线程与前后邻近切片（只读事实源）：\n\n${context}`,
      });
    }
  }
  let tokensUsed = 0;
  const memoryPaths = new Set<string>();

  const finish = (outcome: RunOutcome, error?: string): RunAgentResult => {
    if (session.kind !== "main_chat") {
      port.updateSessionStatus(
        sessionId,
        outcome === "failed" ? "failed" : outcome === "deferred" ? "waiting_approval" : "done",
      );
    }
    if (error) console.error("[shiguang] agent run failed", { sessionId, error });
    return { outcome, tokensUsed, ...(error ? { error } : {}) };
  };

  const postBubble = (markdown: string): void => {
    port.postOutbox({
      targetChannel,
      renderType: "text_bubble",
      payload: {
        markdown,
        ...(sourceThreadIds.length > 0 ? { source_thread_ids: sourceThreadIds } : {}),
        ...(memoryPaths.size > 0 ? { updated_memory_paths: [...memoryPaths] } : {}),
      },
    });
  };

  try {
    // A deferred tool resumes here after the user resolves its approval card.
    for (const event of events.filter((item) => item.type === "approval.resolved")) {
      const approval = port.getApproval(readString(event.payload.approval_id));
      if (!approval) continue;
      const decision = readString(event.payload.decision);
      let content: string;
      if (decision === "approve" && approval.toolName === "send_email") {
        const edited = (event.payload.edited_params ?? {}) as Record<string, string>;
        content = await port.sendApprovedEmail({ ...approval.params, ...edited });
      } else if (decision === "approve") {
        content = `用户已批准 ${approval.toolName}，但该工具当前没有可执行实现。`;
      } else {
        content = "用户拒绝了这次外部动作，未执行。";
      }
      const toolMessage = {
        toolCallId: approval.toolCallId,
        name: approval.toolName,
        content,
      };
      port.appendToolMessage(sessionId, toolMessage);
      history.push({ role: "tool", ...toolMessage });
    }

    if (history.length === 0) {
      history.push({ role: "user", content: "请根据当前上下文开始本轮行动。" });
    }

    let lastText = "";
    for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
      const turn = await llm.complete({ system, messages: history, tools: AGENT_TOOLS });
      tokensUsed += turn.inputTokens + turn.outputTokens;
      lastText = turn.text;

      if (turn.toolCalls.length === 0) {
        port.appendAssistantMessage(sessionId, { text: turn.text, toolCalls: [] });
        if (!turn.text.trim()) return finish("silent");
        postBubble(turn.text);
        return finish("sent");
      }

      const toolCalls: ToolCall[] = turn.toolCalls;
      port.appendAssistantMessage(sessionId, { text: turn.text, toolCalls });
      history.push({ role: "assistant", content: turn.text, toolCalls });

      for (const call of toolCalls) {
        const execution = await executeTool(call, {
          port,
          sessionId,
          targetChannel,
          sourceThreadIds,
        });
        for (const path of execution.memoryPaths ?? []) memoryPaths.add(path);
        const toolMessage = {
          toolCallId: call.id,
          name: call.name,
          content: execution.content,
        };
        port.appendToolMessage(sessionId, toolMessage);
        history.push({ role: "tool", ...toolMessage });
        if (execution.terminal === "silent") return finish("silent");
        if (execution.terminal === "deferred") return finish("deferred");
      }
    }

    if (lastText.trim()) postBubble(lastText);
    return finish("failed", `超过 ${maxSteps} 步仍未收敛`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return finish("failed", message);
  }
};

export const briefingMessage = (briefing: BriefingPayload): string => {
  const highlights = briefing.highlights.map((item) => `- ${item}`).join("\n");
  const reminders = briefing.pending_reminders
    .map((item) => `- ${item.title}：${item.suggested_prompt}`)
    .join("\n");
  return `## ${briefing.date} 微光简报\n\n${highlights}${reminders ? `\n\n### 待跟进\n${reminders}` : ""}`;
};
