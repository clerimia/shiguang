import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";
import type {
  BriefingSection,
  CorridorAtom,
  OutboxMessage,
  Routine,
  Task,
  UserMessage,
} from "@shiguang/shared";
import { truncate } from "../lib/text";
import { completeSimpleText } from "./pi-providers";

export interface DailyLlmContext {
  models: Models;
  modelRef: ModelRef;
  isMock: boolean;
}

export interface DailyBriefingInput {
  date: string;
  companionName: string;
  focusAreas: string[];
  preference: string;
  recentAtoms: CorridorAtom[];
  tasks: Task[];
  routines: Routine[];
  memoryIndex: string;
}

export interface GeneratedBriefing {
  date: string;
  title: string;
  summary: string;
  sections: BriefingSection[];
  highlights: string[];
  pending_reminders: Array<{ title: string; suggested_prompt: string }>;
}

export interface CompanionDiaryInput {
  date: string;
  companionName: string;
  recentAtoms: CorridorAtom[];
  chatUserMessages: UserMessage[];
  chatOutboxMessages: OutboxMessage[];
  tasks: Task[];
  memoryIndex: string;
}

export interface GeneratedDiary {
  date: string;
  title: string;
  content_md: string;
}

const BRIEFING_SYSTEM = `你是「拾光」的晨间简报生成器。请结合用户近期的时光回廊记录、进行中与已完成任务、已启用定时任务与长期记忆索引，严格按照用户的「内容偏好设置」，生成一份克制、具体、不堆废话的今日早间简报。

规则：
1. 只依据提供的事实归纳，绝不编造不存在的日程或事实。
2. 生成 1 至 3 个主题分区（sections），每个分区包含 tag（2-6字分类）、title（简明结论句）、可选 summary、2-4 条 items（title 与可选 detail）、以及可选 suggested_prompt（用户点「问问」时带入对话的问题）。
3. highlights 为 1-4 条今日要点。
4. 只输出严格 JSON，不要输出任何代码块标记或额外解释：
{
  "title": "早间简报",
  "summary": "一句话总览",
  "sections": [
    {
      "tag": "近期待办",
      "title": "...",
      "summary": "...",
      "items": [{ "title": "...", "detail": "..." }],
      "suggested_prompt": "..."
    }
  ],
  "highlights": ["..."],
  "pending_reminders": [{ "title": "...", "suggested_prompt": "..." }]
}`;

const DIARY_SYSTEM = `你是「拾光」助手。现在请以第一人称（「我」）写一篇今天的观察日记，回顾今天用户在时光回廊记下的想法、你们的对话、推进的任务以及记忆脉络。

规则：
1. 语气克制、真诚、具体，像一位安静陪伴的朋友在晚上写的日记，不用空泛抒情。
2. title 是一句简短有力的当天标题（6-20字）。
3. content_md 是 1 到 3 段 Markdown 正文（总字数控制在 120-380 字），直接引用具体事实。
4. 只输出严格 JSON，不要输出代码块标记或额外解释：
{
  "title": "...",
  "content_md": "..."
}`;

const extractJson = (raw: string): unknown => {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) throw new Error("未返回有效 JSON");
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
};

const firstLineText = (value: string, max = 48): string => {
  const line = value
    .split("\n")
    .map((s) => s.trim())
    .find(Boolean);
  return line ? truncate(line, max) : "无正文";
};

const buildMockBriefing = (input: DailyBriefingInput): GeneratedBriefing => {
  const sections: BriefingSection[] = [];
  const openTasks = input.tasks.filter(
    (t) => t.status === "running" || t.status === "waiting_approval",
  );
  const recentDone = input.tasks.filter((t) => t.status === "done").slice(0, 3);

  if (openTasks.length > 0 || recentDone.length > 0) {
    const items = [
      ...openTasks.slice(0, 3).map((task) => ({
        title: truncate(task.title, 48),
        detail: task.status === "waiting_approval" ? "等待你的确认" : "正在推进中",
      })),
      ...recentDone.slice(0, 3 - Math.min(3, openTasks.length)).map((task) => ({
        title: truncate(task.title, 48),
        detail: task.conclusion?.summary
          ? truncate(task.conclusion.summary, 64)
          : "已完成",
      })),
    ];
    sections.push({
      tag: openTasks.length > 0 ? "进行中任务" : "近期进展",
      title:
        openTasks.length > 0
          ? `当前有 ${openTasks.length} 项任务仍在推进`
          : `最近完成了 ${recentDone.length} 项事务`,
      summary: input.preference
        ? `按你的偏好整理：${truncate(input.preference, 40)}`
        : "优先挑一件往前进一格即可。",
      items,
      suggested_prompt: `结合这几项任务（${items.map((i) => i.title).join("、")}），帮我理一下今天的推进顺序。`,
    });
  }

  if (input.recentAtoms.length > 0) {
    const recentItems = input.recentAtoms.slice(0, 3).map((atom) => ({
      title: firstLineText(atom.content || "图片记录", 44),
      detail: atom.reply_count > 0 ? `${atom.reply_count} 条线索回复` : undefined,
    }));
    sections.push({
      tag: "回廊脉络",
      title: `最近记下了 ${input.recentAtoms.length} 条片段`,
      items: recentItems,
      suggested_prompt: `围绕最近的回廊记录（${recentItems.map((i) => i.title).join("；")}），我们聊聊有哪些值得继续深挖？`,
    });
  }

  const activeRoutines = input.routines.filter((r) => r.status === "active");
  if (activeRoutines.length > 0) {
    sections.push({
      tag: "定时节律",
      title: `已启用 ${activeRoutines.length} 个周期安排`,
      items: activeRoutines.slice(0, 3).map((r) => ({
        title: truncate(r.title, 40),
        detail: r.times.length > 0 ? `每天 ${r.times.join("、")}` : r.crons[0],
      })),
      suggested_prompt: "帮我检查一下现在的定时安排有没有需要调整的？",
    });
  }

  if (sections.length === 0) {
    sections.push({
      tag: "今日开篇",
      title: "今天还没有积压的事项",
      summary: input.preference
        ? `将按「${truncate(input.preference, 36)}」为你留意后续动态。`
        : "随时在回廊记下想到的事，或直接交代给我。",
      items: [
        {
          title:
            input.focusAreas.length > 0
              ? `当前关注：${input.focusAreas.join("、")}`
              : "保持轻松节奏",
          detail: "在回廊随手记录，明天早间简报会自动归纳进来。",
        },
      ],
      suggested_prompt: "帮我规划一下今天的重点吧。",
    });
  }

  const highlights = sections.map((s) => s.title).slice(0, 4);
  const pending_reminders = sections
    .filter((s) => Boolean(s.suggested_prompt))
    .slice(0, 3)
    .map((s) => ({
      title: s.tag,
      suggested_prompt: s.suggested_prompt!,
    }));

  return {
    date: input.date,
    title: "早间简报",
    summary: highlights[0] ?? "今日简报已生成",
    sections,
    highlights,
    pending_reminders,
  };
};

const buildMockDiary = (input: CompanionDiaryInput): GeneratedDiary => {
  const atoms = input.recentAtoms;
  const userMsgs = input.chatUserMessages;
  const tasks = input.tasks;

  const firstAtom = atoms[0];
  const firstMsg = userMsgs[0];
  const title = firstAtom
    ? firstLineText(firstAtom.content || "回廊留影", 22)
    : firstMsg
      ? firstLineText(firstMsg.content, 22)
      : tasks[0]
        ? truncate(tasks[0].title, 22)
        : "安静陪伴的一天";

  const paragraphs: string[] = [];

  if (atoms.length > 0) {
    const snippets = atoms
      .slice(0, 3)
      .map((a) => `「${firstLineText(a.content || "图片记录", 32)}」`)
      .join("、");
    paragraphs.push(
      `今天你在时光回廊记下了 ${atoms.length} 条片段，其中提到 ${snippets}。我把它们安静地收进了背景里，留待需要时再串成线索。`,
    );
  }

  if (userMsgs.length > 0 || tasks.length > 0) {
    const parts: string[] = [];
    if (userMsgs.length > 0) {
      parts.push(`我们在主对话里聊了 ${userMsgs.length} 个回合`);
    }
    if (tasks.length > 0) {
      const doneCount = tasks.filter((t) => t.status === "done").length;
      parts.push(`后台推进了 ${tasks.length} 项事情（${doneCount} 项已完成）`);
    }
    paragraphs.push(`${parts.join("，")}。每一次具体的交谈和推进，都在让彼此的默契更清晰一点。`);
  }

  if (paragraphs.length === 0) {
    paragraphs.push(
      `今天没有太多喧闹的输入，${input.companionName}只是在一旁保持在线，随时准备接住你随手记下的任何念头。`,
    );
  }

  return {
    date: input.date,
    title,
    content_md: paragraphs.join("\n\n"),
  };
};

const sanitizeBriefing = (raw: unknown, fallbackDate: string): GeneratedBriefing | null => {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as {
    title?: unknown;
    summary?: unknown;
    sections?: unknown;
    highlights?: unknown;
    pending_reminders?: unknown;
  };
  const sections: BriefingSection[] = [];
  if (Array.isArray(record.sections)) {
    for (const entry of record.sections.slice(0, 5)) {
      if (!entry || typeof entry !== "object") continue;
      const sec = entry as {
        tag?: unknown;
        title?: unknown;
        summary?: unknown;
        items?: unknown;
        suggested_prompt?: unknown;
      };
      if (typeof sec.title !== "string" || !sec.title.trim()) continue;
      const items = Array.isArray(sec.items)
        ? sec.items
            .filter(
              (item): item is { title: string; detail?: string } =>
                Boolean(item) &&
                typeof item === "object" &&
                typeof (item as { title?: unknown }).title === "string",
            )
            .slice(0, 6)
            .map((item) => ({
              title: truncate(item.title, 80),
              ...(typeof item.detail === "string" && item.detail.trim()
                ? { detail: truncate(item.detail, 140) }
                : {}),
            }))
        : [];
      sections.push({
        tag: typeof sec.tag === "string" && sec.tag.trim() ? truncate(sec.tag.trim(), 20) : "今日关注",
        title: truncate(sec.title.trim(), 80),
        ...(typeof sec.summary === "string" && sec.summary.trim()
          ? { summary: truncate(sec.summary.trim(), 160) }
          : {}),
        items,
        ...(typeof sec.suggested_prompt === "string" && sec.suggested_prompt.trim()
          ? { suggested_prompt: truncate(sec.suggested_prompt.trim(), 240) }
          : {}),
      });
    }
  }
  const highlights = Array.isArray(record.highlights)
    ? record.highlights.filter((item): item is string => typeof item === "string").slice(0, 5)
    : [];
  const pending_reminders = Array.isArray(record.pending_reminders)
    ? record.pending_reminders
        .filter(
          (item): item is { title: string; suggested_prompt: string } =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as { title?: unknown }).title === "string" &&
            typeof (item as { suggested_prompt?: unknown }).suggested_prompt === "string",
        )
        .slice(0, 4)
    : [];
  if (sections.length === 0 && highlights.length === 0) return null;
  return {
    date: fallbackDate,
    title:
      typeof record.title === "string" && record.title.trim()
        ? truncate(record.title.trim(), 60)
        : "早间简报",
    summary:
      typeof record.summary === "string" && record.summary.trim()
        ? truncate(record.summary.trim(), 160)
        : highlights[0] ?? "",
    sections,
    highlights,
    pending_reminders,
  };
};

const sanitizeDiary = (raw: unknown, fallbackDate: string): GeneratedDiary | null => {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as { title?: unknown; content_md?: unknown };
  if (typeof record.content_md !== "string" || !record.content_md.trim()) return null;
  return {
    date: fallbackDate,
    title:
      typeof record.title === "string" && record.title.trim()
        ? truncate(record.title.trim(), 80)
        : `${fallbackDate} 观察日记`,
    content_md: truncate(record.content_md.trim(), 12_000),
  };
};

export const generateDailyBriefing = async (
  llm: DailyLlmContext,
  input: DailyBriefingInput,
): Promise<GeneratedBriefing> => {
  if (llm.isMock) return buildMockBriefing(input);
  try {
    const payload = {
      date: input.date,
      companion_name: input.companionName,
      focus_areas: input.focusAreas,
      preference: input.preference,
      recent_corridor: input.recentAtoms.slice(0, 20).map((a) => ({
        created_at: a.created_at,
        content: truncate(a.content, 400),
      })),
      tasks: input.tasks.slice(0, 15).map((t) => ({
        title: t.title,
        status: t.status,
        conclusion: t.conclusion?.summary ?? null,
      })),
      routines: input.routines.slice(0, 10).map((r) => ({
        title: r.title,
        status: r.status,
        times: r.times,
      })),
      memory_index: truncate(input.memoryIndex, 2000),
    };
    const text = await completeSimpleText(
      llm.models,
      llm.modelRef,
      BRIEFING_SYSTEM,
      JSON.stringify(payload),
    );
    const parsed = sanitizeBriefing(extractJson(text), input.date);
    return parsed ?? buildMockBriefing(input);
  } catch (error) {
    console.warn("[shiguang] generateDailyBriefing fallback to deterministic summary", error);
    return buildMockBriefing(input);
  }
};

export const generateCompanionDiary = async (
  llm: DailyLlmContext,
  input: CompanionDiaryInput,
): Promise<GeneratedDiary> => {
  if (llm.isMock) return buildMockDiary(input);
  try {
    const payload = {
      date: input.date,
      companion_name: input.companionName,
      corridor: input.recentAtoms.slice(0, 25).map((a) => ({
        created_at: a.created_at,
        content: truncate(a.content, 500),
      })),
      user_messages: input.chatUserMessages.slice(-20).map((m) => ({
        created_at: m.created_at,
        content: truncate(m.content, 400),
      })),
      tasks: input.tasks.slice(0, 12).map((t) => ({
        title: t.title,
        status: t.status,
        conclusion: t.conclusion?.summary ?? null,
      })),
      memory_index: truncate(input.memoryIndex, 1500),
    };
    const text = await completeSimpleText(
      llm.models,
      llm.modelRef,
      DIARY_SYSTEM,
      JSON.stringify(payload),
    );
    const parsed = sanitizeDiary(extractJson(text), input.date);
    return parsed ?? buildMockDiary(input);
  } catch (error) {
    console.warn("[shiguang] generateCompanionDiary fallback to deterministic summary", error);
    return buildMockDiary(input);
  }
};
