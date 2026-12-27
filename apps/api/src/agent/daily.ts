import type {
  BriefingPeriod,
  BriefingSection,
  ModelUnavailableReason,
  OutboxMessage,
  Moment,
  Task,
  UserMessage,
} from "@shiguang/shared";
import { truncate } from "../lib/text";
import { localDateKey } from "../lib/time";
import type { ModelGuard } from "../durable/model-guard";
import { defaultMessageForReason, inferReasonFromMarker, ModelError } from "./pi-providers";

export class DailyGenerationError extends Error {
  constructor(
    public readonly reason: ModelUnavailableReason,
    message?: string,
    public readonly retryAfterSec?: number,
  ) {
    super(message ?? defaultMessageForReason(reason));
    this.name = "DailyGenerationError";
  }
}

export interface DailyLlmContext {
  guard: Pick<ModelGuard, "text"> & Partial<Pick<ModelGuard, "getStatus">>;
  isMock: boolean;
  allowMock?: boolean;
}

export interface DailyBriefingProfile {
  version: number;
  interests: string[];
  introduction: string;
  observations: string[];
  promptText: string;
}

export interface DailyBriefingInput {
  date: string;
  period?: BriefingPeriod;
  timezone?: string;
  botName: string;
  profile: DailyBriefingProfile;
  preference: string;
  recentMoments: Moment[];
  tasks: Task[];
  routines: Task[];
  memoryIndex: string;
}

export interface GeneratedBriefing {
  date: string;
  period: BriefingPeriod;
  title: string;
  summary: string;
  sections: BriefingSection[];
  highlights: string[];
  pending_reminders: Array<{ title: string; suggested_prompt: string }>;
}

export interface CompanionDiaryInput {
  date: string;
  botName: string;
  recentMoments: Moment[];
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

const MORNING_BRIEFING_SYSTEM = `你是「拾光」的早间简报生成器。请结合用户近期的拾光记录、进行中与已完成任务、已启用定时任务与长期记忆索引，严格按照用户的「内容偏好设置」，生成一份克制、具体、不堆废话的今日早间简报。

规则：
1. 只依据提供的事实归纳，绝不编造不存在的日程或事实。
2. 聚焦今天：重点日程/待跟进、昨日未竟事项、今日建议动作与定时安排。
3. 生成 1 至 3 个主题分区（sections），每个分区包含 tag（2-6字分类）、title（简明结论句）、可选 summary、2-4 条 items（title 与可选 detail）、以及可选 suggested_prompt（用户点「问问」时带入对话的问题）。
4. highlights 为 1-4 条今日要点。
5. 只输出严格 JSON，不要输出任何代码块标记或额外解释：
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

const EVENING_BRIEFING_SYSTEM = `你是「拾光」的晚间简报生成器。请结合用户今天在拾光记下的内容、今日已完成与推进中的任务以及长期记忆索引，严格按照用户的「内容偏好设置」，生成一份克制、温暖、具体的今日晚间简报。

规则：
1. 只依据提供的事实归纳，绝不编造不存在的经历或事实。
2. 聚焦今日收尾与复盘：今日拾光片段与灵感、已完成与推进中的事情、情绪或思考沉淀，并自然衔接今晚的助手观察日记。
3. 生成 1 至 3 个主题分区（sections），每个分区包含 tag（2-6字分类）、title（简明结论句）、可选 summary、2-4 条 items（title 与可选 detail）、以及可选 suggested_prompt（用户点「问问」时带入对话的问题）。
4. highlights 为 1-4 条今日复盘要点。
5. 只输出严格 JSON，不要输出任何代码块标记或额外解释：
{
  "title": "晚间简报",
  "summary": "一句话总览",
  "sections": [
    {
      "tag": "今日回顾",
      "title": "...",
      "summary": "...",
      "items": [{ "title": "...", "detail": "..." }],
      "suggested_prompt": "..."
    }
  ],
  "highlights": ["..."],
  "pending_reminders": [{ "title": "...", "suggested_prompt": "..." }]
}`;

const DIARY_SYSTEM = `你是「拾光」助手。现在请以第一人称（「我」）写一篇今天的观察日记，回顾今天用户在拾光记下的想法、你们的对话、推进的任务以及记忆脉络。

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

const buildMockEveningBriefing = (input: DailyBriefingInput): GeneratedBriefing => {
  const sections: BriefingSection[] = [];
  const tz = input.timezone ?? "Asia/Shanghai";
  const todayMoments = input.recentMoments.filter((moment) => {
    const ms = Date.parse(moment.created_at);
    return Number.isFinite(ms) && localDateKey(tz, ms) === input.date;
  });
  const moments = todayMoments.length > 0 ? todayMoments : input.recentMoments;
  const doneTasks = input.tasks.filter((t) => t.status === "done").slice(0, 3);
  const openTasks = input.tasks
    .filter((t) => t.status === "running" || t.status === "waiting" || t.status === "queued")
    .slice(0, 2);

  if (moments.length > 0) {
    const momentItems = moments.slice(0, 3).map((moment) => ({
      title: firstLineText(moment.content || "图片记录", 44),
      detail: moment.thread_title ? `线索：${moment.thread_title}` : undefined,
    }));
    sections.push({
      tag: "今日拾光",
      title:
        todayMoments.length > 0
          ? `今天记下了 ${todayMoments.length} 条片段`
          : `近期沉淀了 ${moments.length} 条想法`,
      summary: input.preference
        ? `按晚间偏好整理：${truncate(input.preference, 40)}`
        : "把今天留下的念头收拢一下，好安心收尾。",
      items: momentItems,
      suggested_prompt: `结合今天拾光里的记录（${momentItems.map((i) => i.title).join("；")}），帮我复盘一下今天的收获。`,
    });
  }

  if (doneTasks.length > 0 || openTasks.length > 0) {
    const items = [
      ...doneTasks.map((task) => ({
        title: truncate(task.title, 48),
        detail: task.latest_conclusion?.summary
          ? truncate(task.latest_conclusion.summary, 64)
          : "已完成",
      })),
      ...openTasks.map((task) => ({
        title: truncate(task.title, 48),
        detail: task.status === "waiting" ? "等待确认，可留到明天处理" : "仍在推进中",
      })),
    ];
    sections.push({
      tag: "今日进展",
      title:
        doneTasks.length > 0
          ? `完成了 ${doneTasks.length} 项事情`
          : `还有 ${openTasks.length} 项在继续推进`,
      items,
      suggested_prompt: `回顾今天推进的事项（${items.map((i) => i.title).join("、")}），明天最值得先接手哪一件？`,
    });
  }

  if (sections.length === 0) {
    sections.push({
      tag: "今日收尾",
      title: "今天安静平稳地过去了",
      summary: input.preference
        ? `将按「${truncate(input.preference, 36)}」为你整理晚间复盘。`
        : "没有积压的待办，可以顺手看看今晚的观察日记。",
      items: [
        {
          title:
            input.profile.interests.length > 0
              ? `保持关注：${input.profile.interests.join("、")}`
              : "留一点空白给自己",
          detail: "把今天的零星想法记进拾光，或打开今日日记收个尾。",
        },
      ],
      suggested_prompt: "帮我简单复盘一下今天，顺便整理今天的观察日记。",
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
    period: "evening",
    title: "晚间简报",
    summary: highlights[0] ?? "晚间简报已生成",
    sections,
    highlights,
    pending_reminders,
  };
};

const buildMockBriefing = (input: DailyBriefingInput): GeneratedBriefing => {
  if (input.period === "evening") {
    return buildMockEveningBriefing(input);
  }
  const sections: BriefingSection[] = [];
  const openTasks = input.tasks.filter(
    (t) => t.status === "running" || t.status === "waiting" || t.status === "queued",
  );
  const recentDone = input.tasks.filter((t) => t.status === "done").slice(0, 3);

  if (openTasks.length > 0 || recentDone.length > 0) {
    const items = [
      ...openTasks.slice(0, 3).map((task) => ({
        title: truncate(task.title, 48),
        detail: task.status === "waiting" ? "等待你的确认" : "正在推进中",
      })),
      ...recentDone.slice(0, 3 - Math.min(3, openTasks.length)).map((task) => ({
        title: truncate(task.title, 48),
        detail: task.latest_conclusion?.summary
          ? truncate(task.latest_conclusion.summary, 64)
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

  if (input.recentMoments.length > 0) {
    const recentItems = input.recentMoments.slice(0, 3).map((moment) => ({
      title: firstLineText(moment.content || "图片记录", 44),
      detail: moment.thread_title ? `线索：${moment.thread_title}` : undefined,
    }));
    sections.push({
      tag: "拾光脉络",
      title: `最近记下了 ${input.recentMoments.length} 条片段`,
      items: recentItems,
      suggested_prompt: `围绕最近的拾光记录（${recentItems.map((i) => i.title).join("；")}），我们聊聊有哪些值得继续深挖？`,
    });
  }

  const activeRoutines = input.routines.filter((r) => r.schedule?.status === "active");
  if (activeRoutines.length > 0) {
    sections.push({
      tag: "定时节律",
      title: `已启用 ${activeRoutines.length} 个周期安排`,
      items: activeRoutines.slice(0, 3).map((r) => ({
        title: truncate(r.title, 40),
        detail:
          r.schedule && r.schedule.times.length > 0
            ? `每天 ${r.schedule.times.join("、")}`
            : r.schedule?.crons[0],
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
        : "随时在拾光记下想到的事，或直接交代给我。",
      items: [
        {
          title:
            input.profile.interests.length > 0
              ? `当前关注：${input.profile.interests.join("、")}`
              : "保持轻松节奏",
          detail: "在拾光随手记录，明天早间简报会自动归纳进来。",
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
    period: "morning",
    title: "早间简报",
    summary: highlights[0] ?? "今日简报已生成",
    sections,
    highlights,
    pending_reminders,
  };
};

const buildMockDiary = (input: CompanionDiaryInput): GeneratedDiary => {
  const moments = input.recentMoments;
  const userMsgs = input.chatUserMessages;
  const tasks = input.tasks;

  const firstMoment = moments[0];
  const firstMsg = userMsgs[0];
  const title = firstMoment
    ? firstLineText(firstMoment.content || "拾光留影", 22)
    : firstMsg
      ? firstLineText(firstMsg.content, 22)
      : tasks[0]
        ? truncate(tasks[0].title, 22)
        : "安静陪伴的一天";

  const paragraphs: string[] = [];

  if (moments.length > 0) {
    const snippets = moments
      .slice(0, 3)
      .map((a) => `「${firstLineText(a.content || "图片记录", 32)}」`)
      .join("、");
    paragraphs.push(
      `今天你在拾光记下了 ${moments.length} 条片段，其中提到 ${snippets}。我把它们安静地收进了背景里，留待需要时再串成线索。`,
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
      `今天没有太多喧闹的输入，${input.botName}只是在一旁保持在线，随时准备接住你随手记下的任何念头。`,
    );
  }

  return {
    date: input.date,
    title,
    content_md: paragraphs.join("\n\n"),
  };
};

const sanitizeBriefing = (
  raw: unknown,
  fallbackDate: string,
  period: BriefingPeriod,
): GeneratedBriefing | null => {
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
        tag:
          typeof sec.tag === "string" && sec.tag.trim()
            ? truncate(sec.tag.trim(), 20)
            : period === "evening"
              ? "今日回顾"
              : "今日关注",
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
    period,
    title:
      typeof record.title === "string" && record.title.trim()
        ? truncate(record.title.trim(), 60)
        : period === "evening"
          ? "晚间简报"
          : "早间简报",
    summary:
      typeof record.summary === "string" && record.summary.trim()
        ? truncate(record.summary.trim(), 160)
        : (highlights[0] ?? ""),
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

const throwUnavailableFromGuard = async (llm: DailyLlmContext): Promise<never> => {
  const status = await llm.guard.getStatus?.();
  if (status?.held) {
    throw new DailyGenerationError(
      status.reason ?? "unavailable",
      undefined,
      status.retryAfterMs !== undefined ? Math.ceil(status.retryAfterMs / 1000) : undefined,
    );
  }
  if (status?.dailyExhausted) {
    throw new DailyGenerationError("daily_limit");
  }
  if (status?.reason) {
    throw new DailyGenerationError(
      status.reason,
      undefined,
      status.retryAfterMs !== undefined ? Math.ceil(status.retryAfterMs / 1000) : undefined,
    );
  }
  throw new DailyGenerationError("unavailable");
};

const rethrowDailyError = (error: unknown): never => {
  if (error instanceof DailyGenerationError) throw error;
  if (error instanceof ModelError) {
    const reason = error.reason ?? inferReasonFromMarker(error.message) ?? "unavailable";
    throw new DailyGenerationError(reason, undefined, error.retryAfterSec);
  }
  throw new DailyGenerationError("unavailable", "模型返回内容无效，已保留原有内容");
};

export const generateDailyBriefing = async (
  llm: DailyLlmContext,
  input: DailyBriefingInput,
): Promise<GeneratedBriefing> => {
  const period: BriefingPeriod = input.period ?? "morning";
  if (llm.isMock) {
    if (llm.allowMock === false) {
      throw new DailyGenerationError("not_configured", "当前环境不允许使用模拟模型");
    }
    return buildMockBriefing({ ...input, period });
  }
  const payload = {
    date: input.date,
    period,
    bot_name: input.botName,
    profile: {
      version: input.profile.version,
      interests: input.profile.interests,
      introduction: input.profile.introduction,
      observations: input.profile.observations,
      summary: input.profile.promptText,
    },
    preference: input.preference,
    recent_moments: input.recentMoments.slice(0, 20).map((a) => ({
      happened_at: a.happened_at,
      created_at: a.created_at,
      content: truncate(a.content, 400),
      ...(a.tags.length > 0 ? { tags: a.tags } : {}),
      ...(a.thread_title ? { thread_title: a.thread_title } : {}),
      ...(a.attachments.length > 0
        ? {
            attachments: a.attachments.map((att) => ({
              kind: att.kind,
              ...(att.title ? { title: att.title } : {}),
              ...(att.filename ? { filename: att.filename } : {}),
              ...(att.domain ? { domain: att.domain } : {}),
              ...(att.duration_ms !== null ? { duration_ms: att.duration_ms } : {}),
            })),
          }
        : {}),
    })),
    tasks: input.tasks.slice(0, 15).map((t) => ({
      title: t.title,
      status: t.status,
      conclusion: t.latest_conclusion?.summary ?? null,
    })),
    routines: input.routines.slice(0, 10).map((r) => ({
      title: r.title,
      status: r.schedule?.status ?? r.status,
      times: r.schedule?.times ?? [],
    })),
    memory_index: truncate(input.memoryIndex, 2000),
  };
  const systemPrompt = period === "evening" ? EVENING_BRIEFING_SYSTEM : MORNING_BRIEFING_SYSTEM;
  let text: string | undefined;
  try {
    text = await llm.guard.text("briefing", systemPrompt, JSON.stringify(payload));
  } catch (error) {
    return rethrowDailyError(error);
  }
  if (!text) return throwUnavailableFromGuard(llm);
  try {
    const parsed = sanitizeBriefing(extractJson(text), input.date, period);
    if (!parsed) throw new DailyGenerationError("unavailable", "简报生成结果无效，已保留原有内容");
    return parsed;
  } catch (error) {
    return rethrowDailyError(error);
  }
};

export const generateCompanionDiary = async (
  llm: DailyLlmContext,
  input: CompanionDiaryInput,
): Promise<GeneratedDiary> => {
  if (llm.isMock) {
    if (llm.allowMock === false) {
      throw new DailyGenerationError("not_configured", "当前环境不允许使用模拟模型");
    }
    return buildMockDiary(input);
  }
  const payload = {
    date: input.date,
    bot_name: input.botName,
    moments: input.recentMoments.slice(0, 25).map((a) => ({
      happened_at: a.happened_at,
      created_at: a.created_at,
      content: truncate(a.content, 500),
      ...(a.tags.length > 0 ? { tags: a.tags } : {}),
      ...(a.thread_title ? { thread_title: a.thread_title } : {}),
      ...(a.attachments.length > 0
        ? {
            attachments: a.attachments.map((att) => ({
              kind: att.kind,
              ...(att.title ? { title: att.title } : {}),
              ...(att.filename ? { filename: att.filename } : {}),
              ...(att.domain ? { domain: att.domain } : {}),
              ...(att.duration_ms !== null ? { duration_ms: att.duration_ms } : {}),
            })),
          }
        : {}),
    })),
    user_messages: input.chatUserMessages.slice(-20).map((m) => ({
      created_at: m.created_at,
      content: truncate(m.content, 400),
    })),
    tasks: input.tasks.slice(0, 12).map((t) => ({
      title: t.title,
      status: t.status,
      conclusion: t.latest_conclusion?.summary ?? null,
    })),
    memory_index: truncate(input.memoryIndex, 1500),
  };
  let text: string | undefined;
  try {
    text = await llm.guard.text("diary", DIARY_SYSTEM, JSON.stringify(payload));
  } catch (error) {
    return rethrowDailyError(error);
  }
  if (!text) return throwUnavailableFromGuard(llm);
  try {
    const parsed = sanitizeDiary(extractJson(text), input.date);
    if (!parsed) throw new DailyGenerationError("unavailable", "日记生成结果无效，已保留原有内容");
    return parsed;
  } catch (error) {
    return rethrowDailyError(error);
  }
};
