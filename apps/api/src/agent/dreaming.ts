import type { BriefingPayload, CorridorAtom } from "@shiguang/shared";
import { truncate } from "../lib/text";
import { safeMemoryPath } from "../lib/text";
import type { LlmAdapter } from "./types";

export interface DreamingMemoryFile {
  path: string;
  title: string;
  content_md: string;
  /** Version at gather time; used to detect edits made while dreaming ran. */
  version: number;
}

export interface DreamingInput {
  newAtoms: CorridorAtom[];
  taskConclusions: string[];
  memoryFiles: DreamingMemoryFile[];
  watermarkLabel: string | null;
  now: number;
}

export interface DreamingFileOp {
  path: string;
  title?: string;
  content_md: string;
}

export interface DreamingResult {
  files: DreamingFileOp[];
  deletes: string[];
  briefing: BriefingPayload | null;
  /** path -> version observed during Gather, used as the write baseline. */
  base_versions: Record<string, number>;
}

const SYSTEM = `你是「拾光」的夜间 Dreaming 记忆整理器。你的工作是把新发生的事实提纯成长期记忆，并修正过时或错误的旧记忆。

规则：
1. 时光回廊原文是事实源，只能引用，绝不能改写。
2. 只沉淀长期有效的偏好、关系、项目、承诺与结论；不要抄流水账、不要记录一次性的工具调用。
3. 可以修正、合并或淘汰过时的旧记忆；不确定的不要编造。
4. 更新分类笔记时，必须同步维护 MEMORY.md 索引（它是用户的总目录）。
5. 绝不修改 instructions/ 下的行为准则文件，也绝不删除 MEMORY.md。
6. 如果没有值得长期记住的新内容，返回空的 files 与 deletes，并把 briefing 设为 null。
7. 单次最多输出 6 个文件操作，每个文件保持精炼。

只输出严格 JSON，不要输出任何解释或 Markdown 代码块标记：
{
  "files": [{ "path": "people/mentor.md", "title": "导师", "content_md": "# 导师\\n..." }],
  "deletes": ["old/file.md"],
  "briefing": { "date": "2026-11-23", "highlights": ["..."], "pending_reminders": [{ "title": "...", "suggested_prompt": "..." }] } | null
}`;

const emptyResult = (): DreamingResult => ({
  files: [],
  deletes: [],
  briefing: null,
  base_versions: {},
});

const extractJson = (raw: string): unknown => {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) throw new Error("Dreaming 没有返回 JSON");
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
};

const sanitizeResult = (value: unknown, dateLabel: string): DreamingResult => {
  if (!value || typeof value !== "object") return emptyResult();
  const record = value as {
    files?: unknown;
    deletes?: unknown;
    briefing?: unknown;
  };
  const files: DreamingFileOp[] = [];
  if (Array.isArray(record.files)) {
    for (const item of record.files.slice(0, 6)) {
      if (!item || typeof item !== "object") continue;
      const file = item as { path?: unknown; title?: unknown; content_md?: unknown };
      if (typeof file.path !== "string" || typeof file.content_md !== "string") continue;
      try {
        const path = safeMemoryPath(file.path);
        if (path.startsWith("instructions/")) continue;
        files.push({
          path,
          ...(typeof file.title === "string" ? { title: file.title.slice(0, 80) } : {}),
          content_md: file.content_md,
        });
      } catch {
        // Ignore unsafe paths emitted by the model.
      }
    }
  }
  const deletes: string[] = [];
  if (Array.isArray(record.deletes)) {
    for (const item of record.deletes.slice(0, 6)) {
      if (typeof item !== "string") continue;
      try {
        const path = safeMemoryPath(item);
        if (path === "MEMORY.md" || path.startsWith("instructions/")) continue;
        deletes.push(path);
      } catch {
        // Ignore.
      }
    }
  }
  let briefing: BriefingPayload | null = null;
  if (record.briefing && typeof record.briefing === "object") {
    const candidate = record.briefing as {
      date?: unknown;
      highlights?: unknown;
      pending_reminders?: unknown;
    };
    const highlights = Array.isArray(candidate.highlights)
      ? candidate.highlights.filter((item): item is string => typeof item === "string").slice(0, 5)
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
          .slice(0, 4)
      : [];
    if (highlights.length > 0 || reminders.length > 0) {
      briefing = {
        date: typeof candidate.date === "string" ? candidate.date : dateLabel,
        highlights,
        pending_reminders: reminders,
      };
    }
  }
  return { files, deletes, briefing, base_versions: {} };
};

export const reflectDreaming = async (
  llm: LlmAdapter,
  input: DreamingInput,
): Promise<DreamingResult> => {
  if (input.newAtoms.length === 0 && input.taskConclusions.length === 0) return emptyResult();
  if (llm.isMock) return emptyResult();

  const dateLabel = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(input.now));

  const payload = {
    date: dateLabel,
    watermark: input.watermarkLabel,
    new_corridor_records: input.newAtoms.map((atom) => ({
      id: atom.id,
      created_at: atom.created_at,
      content: truncate(atom.content, 800),
      is_reply: atom.root_id !== null,
    })),
    task_conclusions: input.taskConclusions.map((item) => truncate(item, 800)),
    memory_files: input.memoryFiles.map((file) => ({
      path: file.path,
      title: file.title,
      content_md: truncate(file.content_md, 5000),
    })),
  };

  const turn = await llm.complete({
    system: SYSTEM,
    messages: [{ role: "user", content: JSON.stringify(payload) }],
    tools: [],
  });
  try {
    const sanitized = sanitizeResult(extractJson(turn.text), dateLabel);
    // The model never sees versions; we attach the gather-time snapshot here so
    // the commit step can detect edits made while the reflection was running.
    sanitized.base_versions = Object.fromEntries(
      input.memoryFiles.map((file) => [file.path, file.version]),
    );
    return sanitized;
  } catch (error) {
    console.warn("[shiguang] dreaming output could not be parsed", error, turn.text.slice(0, 500));
    return emptyResult();
  }
};
