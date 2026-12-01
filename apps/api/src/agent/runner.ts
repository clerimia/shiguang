import type { ExecutionProfile, MessagePart, ProductionKind, RunOutcome } from "@shiguang/shared";
import { buildSystemPrompt } from "./prompts";
import { COST_BUDGETS, TOOL_SETS } from "./profile";
import { executeTool, toolsFor } from "./tools";
import type {
  AgentEvent,
  AgentMessage,
  AgentPort,
  LlmAdapter,
  RunConclusionPayload,
  ToolCall,
} from "./types";

export interface RunAgentOptions {
  llm: LlmAdapter;
  port: AgentPort;
  sessionId: string;
  events: AgentEvent[];
  timezone: string;
  profile: ExecutionProfile;
  now?: number;
  maxSteps?: number;
}

export interface RunAgentResult {
  outcome: RunOutcome;
  productionKind: ProductionKind;
  conclusion: RunConclusionPayload | null;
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
  const { llm, port, sessionId, events, timezone, profile } = options;
  const now = options.now ?? Date.now();
  const budget = COST_BUDGETS[profile.cost_tier];
  const maxSteps = options.maxSteps ?? budget.maxSteps;
  const session = port.getSessionInfo(sessionId);
  if (!session) {
    return {
      outcome: "failed",
      productionKind: "failed",
      conclusion: null,
      tokensUsed: 0,
      error: `session 不存在：${sessionId}`,
    };
  }

  const target = port.getDeliveryTarget(sessionId);
  const lineage = port.getLineage(sessionId);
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
    profile,
  });

  const history: AgentMessage[] = [];
  if (profile.context_baseline === "accumulated") {
    history.push(...port.getHistory(sessionId, 48));
  } else {
    const turnInput = port.getTurnInput(sessionId);
    if (turnInput) history.push({ role: "user", content: turnInput });
  }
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
  const parts: MessagePart[] = [];
  let conclusion: RunConclusionPayload | null = null;
  let suspended = false;

  const finish = (
    outcome: RunOutcome,
    productionKind: ProductionKind,
    error?: string,
  ): RunAgentResult => {
    if (session.kind !== "main_chat") {
      port.updateSessionStatus(
        sessionId,
        outcome === "failed" ? "failed" : outcome === "deferred" ? "waiting_approval" : "done",
      );
    }
    if (conclusion && session.kind === "task") port.saveConclusion(sessionId, conclusion);
    if (error) console.error("[shiguang] agent run failed", { sessionId, error });
    return {
      outcome,
      productionKind,
      conclusion,
      tokensUsed,
      ...(error ? { error } : {}),
    };
  };

  const deliver = (isFinal: boolean): void => {
    const userFacing = conclusion?.user_facing_message?.trim();
    const content: MessagePart[] = [];
    if (userFacing) {
      content.push({
        type: "text",
        text: userFacing,
        ...(sourceThreadIds.length > 0 ? { source_thread_ids: sourceThreadIds } : {}),
      });
    }
    content.push(...parts);
    if (content.length === 0) return;
    port.postMessage({
      channel: target.channel,
      parts: content,
      notified: target.inTimeline || (target.notifyToTimeline && Boolean(userFacing)),
      isFinal,
      lineage: { ...lineage, is_final: isFinal },
    });
  };

  try {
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

    const toolset = toolsFor(TOOL_SETS[profile.tool_set]);
    for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
      const turn = await llm.complete({ system, messages: history, tools: toolset });
      tokensUsed += turn.inputTokens + turn.outputTokens;

      if (turn.toolCalls.length === 0) {
        port.appendAssistantMessage(sessionId, { text: turn.text, toolCalls: [] });
        const spoken = turn.text.trim();
        conclusion = spoken
          ? { kind: "success", summary: spoken, user_facing_message: spoken }
          : { kind: "success", summary: "本轮没有产生结论。" };
        break;
      }

      const toolCalls: ToolCall[] = turn.toolCalls;
      port.appendAssistantMessage(sessionId, { text: turn.text, toolCalls });
      history.push({ role: "assistant", content: turn.text, toolCalls });

      for (const call of toolCalls) {
        const execution = await executeTool(call, {
          port,
          sessionId,
          timezone,
          sourceThreadIds,
        });
        parts.push(...(execution.parts ?? []));
        const toolMessage = {
          toolCallId: call.id,
          name: call.name,
          content: execution.content,
        };
        port.appendToolMessage(sessionId, toolMessage);
        history.push({ role: "tool", ...toolMessage });
        if (execution.conclusion) conclusion = execution.conclusion;
        if (execution.terminal === "reported") {
          deliver(true);
          return finish(
            conclusion?.user_facing_message ? "sent" : "silent",
            conclusion?.kind ?? "success",
          );
        }
        if (execution.terminal === "deferred") {
          suspended = true;
          break;
        }
      }
      if (suspended) break;
    }

    if (suspended) {
      deliver(false);
      return finish("deferred", conclusion?.kind ?? "partial");
    }
    if (!conclusion) {
      conclusion = { kind: "degraded", summary: `超过 ${maxSteps} 步仍未收敛` };
    }
    deliver(true);
    return finish(
      conclusion.user_facing_message ? "sent" : "silent",
      conclusion.kind,
      conclusion.kind === "degraded" ? `超过 ${maxSteps} 步仍未收敛` : undefined,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    conclusion = { kind: "failed", summary: message };
    deliver(true);
    return finish("failed", "failed", message);
  }
};
