import type { ActiveTaskSummary, AgentEvent, SessionInfo } from "./types";
import type { Companion } from "@shiguang/shared";
import { truncate } from "../lib/text";

interface SystemPromptInput {
  companion: Companion;
  instructions: string;
  memoryIndex: string;
  activeTasks: ActiveTaskSummary[];
  session: SessionInfo;
  events: AgentEvent[];
  now: number;
  timezone: string;
}

const fmt = (ms: number, timezone: string): string =>
  new Intl.DateTimeFormat("zh-CN", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));

const sessionLabel = (session: SessionInfo): string => {
  switch (session.kind) {
    case "main_chat":
      return "主对话";
    case "task":
      return "后台任务";
    case "routine_run":
      return "定时唤醒";
    case "dreaming":
      return "夜间 Dreaming";
  }
};

const describeEvents = (events: AgentEvent[]): string => {
  if (events.length === 0) return "（无）";
  return events
    .map((event) => {
      switch (event.type) {
        case "chat.message":
          return "- 用户发来一条主对话消息。";
        case "handoff": {
          const ids = Array.isArray(event.payload.handoff_root_ids)
            ? (event.payload.handoff_root_ids as string[]).length
            : 0;
          return `- 用户想和你深入聊聊时光回廊里的 ${ids} 条记录，完整时序与邻近切片见对话上下文。`;
        }
        case "timer.followup":
          return `- 到期跟进闹钟：${String(event.payload.note ?? "无备注")}。请先核查用户是否已完成，若无价值务必 stay_silent。`;
        case "routine.run":
          return "- 周期定时任务被触发。请执行任务指令；若发现无事值得打扰，调用 stay_silent。";
        case "approval.resolved": {
          const decision = event.payload.decision === "approve" ? "已批准" : "已拒绝";
          return `- 用户${decision}了一次挂起的外部动作。`;
        }
        case "task.reply":
          return "- 用户在某任务线程中追加了指示。";
        case "dreaming.trigger":
          return "- 手动触发一次记忆整理。";
        default:
          return `- 事件：${event.type}`;
      }
    })
    .join("\n");
};

const activeTasksBlock = (tasks: ActiveTaskSummary[]): string => {
  if (tasks.length === 0) return "（当前没有进行中的后台任务）";
  return tasks
    .map((task) => `- [${task.status}] ${task.title}（${task.id}）：${task.summary}`)
    .join("\n");
};

/** Assemble the <=~2k-token steady-state context described in the HLD. */
export const buildSystemPrompt = (input: SystemPromptInput): string => {
  const name = input.companion.name.trim() || "拾光";
  return `你是「${name}」，用户长期共处的个人智能体，运行在拾光（ShiGuang）中。

当前时间：${fmt(input.now, input.timezone)}
会话类型：${sessionLabel(input.session)}（${input.session.id}）

## 行为准则
${truncate(input.instructions, 3500)}

## 长期记忆索引 MEMORY.md
${truncate(input.memoryIndex, 4500)}

## 进行中的后台任务
${activeTasksBlock(input.activeTasks)}

## 本轮触发
${describeEvents(input.events)}

## 工作原则
1. 时光回廊是只读事实源，永远不要修改或删除用户的原始记录。
2. 普通回复直接输出文本，系统会自动投递为消息卡片；需要额外投递时用 send_message。
3. 定时器 / 周期任务醒来时先核查现状，若事情已经完成或没有新价值，调用 stay_silent 安静结束，不发废话。
4. 任何对外真实副作用（发邮件等）必须调用 send_email，由系统挂起并等待用户编辑审批；绝不要假装已发送。
5. 记忆只沉淀长期有效的偏好、关系、项目与结论；写入用 memory_write，保持精简、可读。
6. 多步、耗时的整理工作应调用 create_task 拆进后台任务，不阻塞主对话。
7. 回答使用简体中文，具体、克制、有依据；可以引用回廊与记忆中的事实。`;
};
