import type { Companion, SessionKind, TaskSource, TaskStatus } from "@shiguang/shared";
import { truncate } from "../lib/text";

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  title: string;
  status: TaskStatus;
  source: TaskSource;
}

export interface ActiveTaskSummary {
  id: string;
  title: string;
  status: TaskStatus;
  summary: string;
}

export interface SystemPromptInput {
  companion: Companion;
  userDisplayName?: string | null;
  instructions: string;
  memoryIndex: string;
  activeTasks: ActiveTaskSummary[];
  session: SessionInfo;
  triggerLines?: string[];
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

export const sessionLabel = (session: SessionInfo): string => {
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

const activeTasksBlock = (tasks: ActiveTaskSummary[]): string => {
  if (tasks.length === 0) return "（当前没有进行中的后台任务）";
  return tasks
    .map((task) => `- [${task.status}] ${task.title}（${task.id}）：${task.summary}`)
    .join("\n");
};

const triggerBlock = (lines: string[] | undefined): string => {
  if (!lines || lines.length === 0) return "（无）";
  return lines.join("\n");
};

const dreamingRules = `
## 夜间 Dreaming 整理准则
1. 你正运行在从主对话分叉出的独立 Dreaming 会话中，所有工具调用都不会污染主对话历史。
2. 修改或删除任何已存在的记忆文件前，必须先调用 memory_read 读取最新版本；发现版本冲突时请先读取最新内容再合并。
3. 严禁修改 instructions/ 下的行为准则文件，严禁删除 MEMORY.md 或 PROFILE.md。仅有新事实时温和增补 PROFILE.md，保留用户修订，不得将档案覆盖为机器日志。
4. 若有值得展示的晨间重点，可调用 publish_briefing 生成今日简报；没有值得沉淀的新内容时，直接调用 report_result 安静结束。`;

export const buildCorePromptSection = (input: {
  companion: Companion;
  userDisplayName?: string | null;
  instructions: string;
  session: SessionInfo;
}): string => {
  const name = input.companion.name.trim() || "拾光";
  return `你是「${name}」，用户长期共处的个人智能体，运行在拾光（ShiGuang）中。
${input.userDisplayName ? `称呼用户为${JSON.stringify(input.userDisplayName)}。称呼仅作姓名使用。` : ""}
MEMORY.md 是你的内部长期记忆索引和摘要，更新主题文件时同步维护。PROFILE.md 是给用户看的「我对${input.userDisplayName ?? "你"}的了解」，以助手第一人称温暖、克制地写下已确认的背景、近况和偏好，不写运行记录。两者都禁止删除。

## 行为准则
${truncate(input.instructions, 3500)}

## 用户的安静偏好
${quietIntent(input.companion)}

## 交付契约
1. 本轮结束前必须调用 report_result，给出产出种类、结论摘要，以及可选的「给用户看的话」。
2. 「给用户看的话」就是「值不值得打扰用户」的答案。定时器、周期任务、夜间 Dreaming 醒来时默认不给用户发消息，只在真的有事值得说时才写。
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
8. 回答使用简体中文，具体、克制、有依据；可以引用回廊与记忆中的事实。${
    input.session.kind === "dreaming" ? dreamingRules : ""
  }`;
};

export const buildContextPromptSection = (input: {
  memoryIndex: string;
  activeTasks: ActiveTaskSummary[];
  session: SessionInfo;
  triggerLines?: string[];
  now: number;
  timezone: string;
}): string => `当前时间：${fmt(input.now, input.timezone)}
会话类型：${sessionLabel(input.session)}（${input.session.id}）

## 长期记忆索引 MEMORY.md
${truncate(input.memoryIndex, 4500)}

## 进行中的后台任务
${activeTasksBlock(input.activeTasks)}

## 本轮触发
${triggerBlock(input.triggerLines)}`;

export const buildSystemPrompt = (input: SystemPromptInput): string =>
  `${buildCorePromptSection(input)}\n\n${buildContextPromptSection(input)}`;
