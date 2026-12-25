import type { BriefingPayload, MemoryFileSummary, StreamEntry } from "@shiguang/shared";
import { localDateKey } from "../lib/time";
import { truncate } from "../lib/text";

export interface DreamingPromptEntry {
  id: string;
  root_id: string | null;
  created_at: string;
  happened_at?: string;
  content: string;
  thread_title?: string | null;
  tags?: string[];
  attachment_summaries?: string[];
}

export interface DreamingPromptInput {
  userDisplayName?: string | null;
  newEntries: Array<
    DreamingPromptEntry | Pick<StreamEntry, "id" | "root_id" | "created_at" | "content">
  >;
  taskConclusions: Array<{ taskId: string; runId: string; title: string; text: string }>;
  memoryFiles: MemoryFileSummary[];
  timezone: string;
  now: number;
}

export const sanitizeBriefingPayload = (
  raw: unknown,
  fallbackDate: string,
): BriefingPayload | null => {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as {
    date?: unknown;
    highlights?: unknown;
    pending_reminders?: unknown;
  };
  const highlights = Array.isArray(candidate.highlights)
    ? candidate.highlights
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => truncate(item.trim(), 200))
        .slice(0, 5)
    : [];
  const reminders = Array.isArray(candidate.pending_reminders)
    ? candidate.pending_reminders
        .filter(
          (item): item is { title: string; suggested_prompt: string } =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as { title?: unknown }).title === "string" &&
            typeof (item as { suggested_prompt?: unknown }).suggested_prompt === "string",
        )
        .map((item) => ({
          title: truncate(item.title.trim(), 80),
          suggested_prompt: truncate(item.suggested_prompt.trim(), 240),
        }))
        .slice(0, 4)
    : [];
  if (highlights.length === 0 && reminders.length === 0) return null;
  const normalizedDate =
    typeof candidate.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(candidate.date)
      ? candidate.date
      : fallbackDate;
  return {
    date: normalizedDate,
    highlights,
    pending_reminders: reminders,
  };
};

export const buildDreamingUserPrompt = (input: DreamingPromptInput): string => {
  const dateLabel = localDateKey(input.timezone, input.now);
  const streamSection =
    input.newEntries.length > 0
      ? input.newEntries
          .map((entry) => {
            const rich = entry as DreamingPromptEntry;
            const when = rich.happened_at || entry.created_at;
            const meta: string[] = [entry.id];
            if (entry.root_id) meta.push(`回复 ${entry.root_id}`);
            if (rich.thread_title) meta.push(`线索：${rich.thread_title}`);
            if (rich.tags && rich.tags.length > 0) {
              meta.push(rich.tags.map((t) => `#${t}`).join(" "));
            }
            const attach =
              rich.attachment_summaries && rich.attachment_summaries.length > 0
                ? ` 附件：${rich.attachment_summaries.join("；")}`
                : "";
            return `- [${when}] (${meta.join(" · ")}) ${truncate(entry.content, 600)}${attach}`;
          })
          .join("\n")
      : "（上次整理以来没有新增拾光记录）";

  const tasksSection =
    input.taskConclusions.length > 0
      ? input.taskConclusions
          .map((item) => `- ${item.title}（${item.taskId}）：${truncate(item.text, 400)}`)
          .join("\n")
      : "（上次整理以来没有新增任务结论）";

  const filesSection =
    input.memoryFiles.length > 0
      ? input.memoryFiles
          .map((file) => {
            const readOnly =
              file.path === "SOUL.md" || file.path.startsWith("instructions/")
                ? " [只读，禁止修改或删除]"
                : "";
            return `- ${file.path} · ${file.title}${readOnly}`;
          })
          .join("\n")
      : "（暂无记忆文件）";

  return `现在开始一次夜间 Dreaming 记忆整理（日期：${dateLabel}）。
你从主对话分叉而来，可以直接参照近期对话背景，也可以调用工具自由多步查看与整理：

1. 本次增量拾光（Stream）记录（只读事实源，严禁改写原文）：
${streamSection}

2. 近期后台任务结论：
${tasksSection}

3. 现有长期记忆文件列表（写或删任何已存在的文件前，必须先调用 memory_read 读取最新版以获取版本基线；禁止修改 SOUL.md 或 instructions/ 下的文件，禁止删除 MEMORY.md、PROFILE.md 和 SOUL.md）：
${filesSection}

整理步骤建议：
- 先用 memory_list / memory_read 阅读需要核对或合并的现有记忆文件（以及 MEMORY.md 总目录）；
- 用 memory_write 增量沉淀长期有效的偏好、关系、项目与结论（写分卷文件时请同步维护 MEMORY.md 索引）；用 memory_delete 清理明确过时或合并后的冗余文件；
- MEMORY.md 只维护内部索引和长期摘要。仅当出现新的可靠事实时，先读 PROFILE.md，再以我的第一人称温和增补「我对${input.userDisplayName ?? "你"}的了解」正文，保留用户的修订。只写背景、当前关注与偏好习惯，不重复标题，严禁写成机器日志；
- 若有值得用户清晨一眼看到的今日重点，可调用 publish_briefing 发布晨间简报；
- 最后必须调用 report_result 结束（summary 必填概括本次整理结果；除非确需主动提醒，通常不填 user_facing_message 保持夜间安静）。`;
};
