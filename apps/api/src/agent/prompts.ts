import type { ActiveTaskSummary, AgentEvent, SessionInfo } from "./types";
import type { Companion, ExecutionProfile } from "@shiguang/shared";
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
  profile: ExecutionProfile;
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
      return session.source === "routine_schedule" ? "周期例程运行" : "后台任务";
    case "routine_setup":
      return "周期安排会话";
    case "dreaming":
      return "夜间 Dreaming";
  }
};

/** The quiet switch states a user preference; the model still decides. */
const quietIntent = (companion: Companion): string =>
  companion.quiet_mode
    ? "用户开启了「默认保持安静」：自己醒来时，只有真的值得说才给用户写一句话。"
    : "用户没有开启「默认保持安静」：有事就可以直接告诉用户。";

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
          return `- 到期跟进闹钟：${String(event.payload.note ?? "无备注")}。请先核查用户是否已完成，若无价值就不要给用户发消息。`;
        case "routine.run":
          return "- 周期定时任务被触发。请执行任务指令；若没有值得打扰用户的事，就不要给用户发消息。";
        case "approval.resolved": {
          const decision = event.payload.decision === "approve" ? "已批准" : "已拒绝";
          return `- 用户${decision}了一次挂起的外部动作。`;
        }
        case "task.reply":
          return "- 用户在某任务线程中追加了指示。";
        case "routine.setup":
          return "- 用户在周期安排会话里描述需求，请把自然语言翻译成触发时刻。";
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

## 用户的安静偏好
${quietIntent(input.companion)}

## 长期记忆索引 MEMORY.md
${truncate(input.memoryIndex, 4500)}

## 进行中的后台任务
${activeTasksBlock(input.activeTasks)}

## 本轮触发
${describeEvents(input.events)}

## 交付契约
1. 本轮结束前必须调用 report_result，给出产出种类、结论摘要，以及可选的「给用户看的话」。
2. 「给用户看的话」就是「值不值得打扰用户」的答案。定时器、周期任务醒来时默认不给用户发消息，只在真的有事值得说时才写。
3. 你在主对话里回复用户时，「给用户看的话」是必需的——那是用户真正会读到的回复。
4. 一次交付可以包含多块内容：任务卡、审批卡、记忆更新都会和你的回复出现在同一条消息里，你不需要为它们单独说话。
5. 结论摘要必填，它会进任务详情与审计；给用户看的话可选。

## 工作原则
1. 时光回廊是只读事实源，永远不要修改或删除用户的原始记录。
2. 需要额外补充说明时用 send_message，它会并入同一条消息，不会另起一条。
3. 任何对外真实副作用（发邮件等）必须调用 send_email，由系统挂起并等待用户编辑审批；绝不要假装已发送。
4. 记忆只沉淀长期有效的偏好、关系、项目与结论；写入用 memory_write，保持精简、可读。
5. 多步、耗时的整理工作应调用 create_task 拆进后台任务，不阻塞主对话。
6. 安排周期任务用 create_routine：先不带 confirm 预览，把频率与时间复述给用户确认，确认后再带 confirm=true 调用。
7. 想回答「之前那件事怎么样了」，用 list_tasks 查结论，不要凭空猜。
8. 回答使用简体中文，具体、克制、有依据；可以引用回廊与记忆中的事实。`;
};
