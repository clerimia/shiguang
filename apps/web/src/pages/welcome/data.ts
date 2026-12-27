import type { MemoryFile } from "@shiguang/shared";

export const BOT_NAME_POOL = [
  "拾光",
  "阿澈",
  "知夏",
  "松子",
  "小满",
  "闻溪",
  "青禾",
  "星野",
] as const;

export const TOPIC_GRAPH: Record<string, readonly string[]> = {
  摄影: ["街拍", "胶片", "风光"],
  人工智能: ["AI Agent", "开源", "机器人"],
  美食: ["烘焙", "咖啡", "家常菜"],
  旅行: ["城市漫游", "徒步", "自驾"],
  阅读: ["科幻", "散文", "历史"],
  独立开发: ["产品设计", "编程"],
  电影: ["纪录片", "动画"],
  运动: ["跑步", "骑行"],
  音乐: ["演出", "爵士"],
  宠物: ["猫", "狗"],
  理财: ["储蓄", "基金"],
  艺术: ["绘画", "建筑"],
  生活: ["做饭", "园艺", "散步"],
  科学: ["天文", "自然"],
  游戏: ["独立游戏", "桌游"],
  职业成长: ["求职", "语言学习"],
};

export const BASE_TOPICS = Object.keys(TOPIC_GRAPH);

export const MAX_NAME_LENGTH = 40;
export const MAX_BIO_LENGTH = 320;
export const MAX_INTERESTS = 8;
export const MAX_INTEREST_LENGTH = 40;

export const PROFILE_TITLE = "我对你的了解";
export const PROFILE_SECTION_INTRO = "自我介绍";
export const PROFILE_SECTION_INTERESTS = "明确兴趣";
export const PROFILE_SECTION_OBSERVATIONS = "Bot 观察";
const SOURCE_PREFIX = "<!-- shiguang source:";

export const DEFAULT_PROFILE_SEED_MD = `# ${PROFILE_TITLE}\n\n## ${PROFILE_SECTION_INTRO}\n\n## ${PROFILE_SECTION_INTERESTS}\n\n## ${PROFILE_SECTION_OBSERVATIONS}\n`;

export const INSTALLATION_STORAGE_KEY = "shiguang.welcome.installation_id";
const SAFE_INSTALLATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function normalizeNewlines(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

export function normalizeInterest(raw: string): string {
  return raw
    .replaceAll("\0", "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, MAX_INTEREST_LENGTH)
    .trim();
}

export function dedupeInterests(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const item = normalizeInterest(raw);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_INTERESTS) break;
  }
  return out;
}

export function randomItemExcluding(pool: readonly string[], current: string): string {
  const candidates = pool.filter((item) => item !== current);
  const source = candidates.length > 0 ? candidates : pool;
  return source[Math.floor(Math.random() * source.length)] ?? current;
}

export function escapeProfilePlainText(text: string): string {
  const sanitized = normalizeNewlines(text)
    .replaceAll("\0", "")
    .replaceAll("<!--", "&lt;!--")
    .replaceAll("-->", "--&gt;");

  return sanitized
    .split("\n")
    .map((line) => {
      if (/^ {0,3}#/.test(line)) return line.replace(/^( {0,3})#/, "$1\\#");
      if (/^ {0,3}(?:```|~~~)/.test(line)) return line.replace(/^( {0,3})(```|~~~)/, "$1\\$2");
      if (/^ {0,3}>/.test(line)) return line.replace(/^( {0,3})>/, "$1\\>");
      if (/^ {0,3}[-*+](?:\s|$)/.test(line)) return line.replace(/^( {0,3})([-*+])/, "$1\\$2");
      if (/^ {0,3}\d+[.)](?:\s|$)/.test(line)) return line.replace(/^( {0,3}\d+)([.)])/, "$1\\$2");
      if (/^ {0,3}(?:===+|---+)\s*$/.test(line)) return line.replace(/^( {0,3})([=-])/, "$1\\$2");
      return line;
    })
    .join("\n");
}

export function buildProfileDraftMd(input: {
  bio?: string | null;
  interests?: readonly string[] | null;
}): string {
  const intro = escapeProfilePlainText(input.bio ?? "").trim();
  const interests = dedupeInterests(input.interests ?? []);
  const interestLines = interests.map(
    (item) => `- ${escapeProfilePlainText(item).replace(/[\r\n]+/g, " ")}`,
  );
  const introBlock = intro ? `\n${intro}\n` : "\n";
  const interestsBlock = interestLines.length > 0 ? `\n${interestLines.join("\n")}\n` : "\n";
  return `# ${PROFILE_TITLE}\n\n## ${PROFILE_SECTION_INTRO}\n${introBlock}\n## ${PROFILE_SECTION_INTERESTS}\n${interestsBlock}\n## ${PROFILE_SECTION_OBSERVATIONS}\n`;
}

export function isUntouchedSeedProfile(file?: MemoryFile | null): boolean {
  if (!file) return false;
  return (
    file.version === 1 &&
    file.updated_by === "system" &&
    normalizeNewlines(file.content_md) === DEFAULT_PROFILE_SEED_MD
  );
}

interface ParsedDraftResult {
  ok: true;
  introduction: string;
  interests: string[];
  observations: string;
}

interface ParsedDraftError {
  ok: false;
  error: string;
}

export function parseProfileDraftMd(content: string): ParsedDraftResult | ParsedDraftError {
  const lines = normalizeNewlines(content).split("\n");
  let fence: { char: "`" | "~"; length: number } | null = null;
  let current: "introduction" | "interests" | "observations" | null = null;
  let sawTitle = false;
  const seenHeadings = new Set<string>();
  const seenCanonical = new Set<string>();
  const buckets = {
    introduction: [] as string[],
    interests: [] as string[],
    observations: [] as string[],
  };

  for (const line of lines) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = null;
      }
      if (current) buckets[current].push(line);
      continue;
    }
    if (line.trimStart().startsWith(SOURCE_PREFIX)) continue;

    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      const run = open[1]!;
      const ch = run[0] as "`" | "~";
      if (!(ch === "`" && line.slice(open[0].length).includes("`"))) {
        fence = { char: ch, length: run.length };
        if (current) buckets[current].push(line);
        continue;
      }
    }

    const h1 = /^ {0,3}#(?!#)(?:\s+(.*?))?(?:\s+#+)?[ \t]*$/.exec(line);
    if (h1) {
      const text = (h1[1] ?? "").trim();
      if (text === PROFILE_TITLE) {
        if (sawTitle) return { ok: false, error: `包含重复标题：# ${PROFILE_TITLE}` };
        sawTitle = true;
      }
      current = null;
      continue;
    }

    const h2 = /^ {0,3}##(?!#)(?:\s+(.*?))?(?:\s+#+)?[ \t]*$/.exec(line);
    if (h2) {
      const text = (h2[1] ?? "").trim();
      if (!text) return { ok: false, error: "包含空的二级标题" };
      if (seenHeadings.has(text)) return { ok: false, error: `包含重复章节：## ${text}` };
      seenHeadings.add(text);
      if (text === PROFILE_SECTION_INTRO) {
        current = "introduction";
        seenCanonical.add(current);
      } else if (text === PROFILE_SECTION_INTERESTS) {
        current = "interests";
        seenCanonical.add(current);
      } else if (text === PROFILE_SECTION_OBSERVATIONS) {
        current = "observations";
        seenCanonical.add(current);
      } else {
        current = null;
      }
      continue;
    }

    if (current) buckets[current].push(line);
  }

  for (const key of ["introduction", "interests", "observations"] as const) {
    if (!seenCanonical.has(key)) {
      const heading =
        key === "introduction"
          ? PROFILE_SECTION_INTRO
          : key === "interests"
            ? PROFILE_SECTION_INTERESTS
            : PROFILE_SECTION_OBSERVATIONS;
      return { ok: false, error: `缺少必要章节：## ${heading}` };
    }
  }

  const interests: string[] = [];
  const seenInterests = new Set<string>();
  for (const line of buckets.interests) {
    if (!line.trim()) continue;
    const match = /^- (.+)$/.exec(line);
    if (!match) return { ok: false, error: "「明确兴趣」仅支持 `- 条目` 列表" };
    const item = match[1]!.trim();
    if (!item) return { ok: false, error: "「明确兴趣」存在空条目" };
    if (item.length > MAX_INTEREST_LENGTH) {
      return { ok: false, error: `「明确兴趣」每项不能超过 ${MAX_INTEREST_LENGTH} 字` };
    }
    if (seenInterests.has(item)) continue;
    seenInterests.add(item);
    interests.push(item);
    if (interests.length > MAX_INTERESTS) {
      return { ok: false, error: `「明确兴趣」最多 ${MAX_INTERESTS} 项` };
    }
  }

  return {
    ok: true,
    introduction: buckets.introduction.join("\n").trim(),
    interests,
    observations: buckets.observations.join("\n").trim(),
  };
}

export function readStoredInstallationId(): string | null {
  try {
    const raw = window.sessionStorage.getItem(INSTALLATION_STORAGE_KEY);
    if (!raw || !SAFE_INSTALLATION_ID.test(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function saveStoredInstallationId(id: string): void {
  if (!SAFE_INSTALLATION_ID.test(id)) return;
  try {
    window.sessionStorage.setItem(INSTALLATION_STORAGE_KEY, id);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function clearStoredInstallationId(): void {
  try {
    window.sessionStorage.removeItem(INSTALLATION_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
