import type { BriefingPayload, CorridorAtom, MemoryFileSummary } from "@shiguang/shared";
import { localDateKey } from "../lib/time";
import { truncate } from "../lib/text";

export interface DreamingPromptInput {
  userDisplayName?: string | null;
  newAtoms: CorridorAtom[];
  taskConclusions: Array<{ sessionId: string; title: string; text: string }>;
  memoryFiles: MemoryFileSummary[];
  watermarkLabel: string | null;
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

/**
 * Builds the Dreaming prompt appended inside a forked child conversation of `root`.
 * The model inspects existing memories with `memory_read`, updates or deletes
 * stale files under optimistic locking, optionally calls `publish_briefing`,
 * and concludes via `report_result`.
 */
export const buildDreamingUserPrompt = (input: DreamingPromptInput): string => {
  const dateLabel = localDateKey(input.timezone, input.now);
  const atomsSection =
    input.newAtoms.length > 0
      ? input.newAtoms
          .map(
            (atom) =>
              `- [${atom.created_at}] (${atom.id}${atom.root_id ? ` 回复 ${atom.root_id}` : ""}) ${truncate(atom.content, 600)}`,
          )
          .join("\n")
      : "（上次整理以来没有新增回廊记录）";

  const tasksSection =
    input.taskConclusions.length > 0
      ? input.taskConclusions
          .map((item) => `- ${item.title}（${item.sessionId}）：${truncate(item.text, 400)}`)
          .join("\n")
      : "（上次整理以来没有新增任务结论）";

  const filesSection =
    input.memoryFiles.length > 0
      ? input.memoryFiles
          .map((file) => {
            const readOnly = file.path.startsWith("instructions/") ? " [只读，禁止修改或删除]" : "";
            return `- ${file.path} · ${file.title}${readOnly}`;
          })
          .join("\n")
      : "（暂无记忆文件）";

  return `现在开始一次夜间 Dreaming 记忆整理（日期：${dateLabel}，上次水位：${input.watermarkLabel ?? "首次整理"}）。
你从主对话分叉而来，可以直接参照近期对话背景，也可以调用工具自由多步查看与整理：

1. 本次增量时光回廊记录（只读事实源，严禁改写原文）：
${atomsSection}

2. 近期后台任务结论：
${tasksSection}

3. 现有长期记忆文件列表（写或删任何已存在的文件前，必须先调用 memory_read 读取最新版以获取版本基线；禁止修改 instructions/ 下的行为准则，禁止删除 MEMORY.md 和 PROFILE.md）：
${filesSection}

整理步骤建议：
- 先用 memory_list / memory_read 阅读需要核对或合并的现有记忆文件（以及 MEMORY.md 总目录）；
- 用 memory_write 增量沉淀长期有效的偏好、关系、项目与结论（写分卷文件时请同步维护 MEMORY.md 索引）；用 memory_delete 清理明确过时或合并后的冗余文件；
- MEMORY.md 只维护内部索引和长期摘要。仅当出现新的可靠事实时，先读 PROFILE.md，再以我的第一人称温和增补「我对${input.userDisplayName ?? "你"}的了解」正文，保留用户的修订。只写背景、当前关注与偏好习惯，不重复标题，严禁写成机器日志；
- 若有值得用户清晨一眼看到的今日重点，可调用 publish_briefing 发布晨间简报；
- 最后必须调用 report_result 结束（summary 必填概括本次整理结果；除非确需主动提醒，通常不填 user_facing_message 保持夜间安静）。`;
};
