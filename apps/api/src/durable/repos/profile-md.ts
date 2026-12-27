import type { SqliteExecutor } from "../sqlite";
import { ApiError } from "../../lib/errors";
import { truncate } from "../../lib/text";
import { DEFAULT_PROFILE_MD } from "../schema";

export const PROFILE_TITLE = "我对你的了解";
export const PROFILE_SECTION_INTRO = "自我介绍";
export const PROFILE_SECTION_INTERESTS = "明确兴趣";
export const PROFILE_SECTION_OBSERVATIONS = "Bot 观察";

export const PROFILE_CANONICAL_HEADINGS = [
  PROFILE_SECTION_INTRO,
  PROFILE_SECTION_INTERESTS,
  PROFILE_SECTION_OBSERVATIONS,
] as const;

export const MAX_PROFILE_INTERESTS = 8;
export const MAX_PROFILE_INTEREST_LENGTH = 40;
export const PROFILE_SUMMARY_MAX_CHARS = 1500;
export const SOURCE_PREFIX = "<!-- shiguang source:";

type CanonicalSectionKey = "introduction" | "interests" | "observations";

const HEADING_TO_KEY: ReadonlyMap<string, CanonicalSectionKey> = new Map([
  [PROFILE_SECTION_INTRO, "introduction"],
  [PROFILE_SECTION_INTERESTS, "interests"],
  [PROFILE_SECTION_OBSERVATIONS, "observations"],
]);

const normalizeNewlines = (value: string): string =>
  value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

export const stripSourceAnnotation = (content: string): string =>
  normalizeNewlines(content)
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(SOURCE_PREFIX))
    .join("\n")
    .trimEnd();

/**
 * Escapes user-provided plain text so it cannot inject Markdown headings,
 * fenced code blocks, list markers, blockquotes, setext underlines, or HTML
 * comments (including `<!-- shiguang source: ... -->` annotations).
 */
export const escapeProfilePlainText = (text: string): string => {
  const sanitized = normalizeNewlines(text)
    .replaceAll("\0", "")
    .replaceAll("<!--", "&lt;!--")
    .replaceAll("-->", "--&gt;");

  return sanitized
    .split("\n")
    .map((line) => {
      let out = line;
      if (/^ {0,3}#{1,6}(?:\s|$)/.test(out) || /^ {0,3}#/.test(out)) {
        out = out.replace(/^( {0,3})#/, "$1\\#");
      } else if (/^ {0,3}(?:```|~~~)/.test(out)) {
        out = out.replace(/^( {0,3})(```|~~~)/, "$1\\$2");
      } else if (/^ {0,3}>/.test(out)) {
        out = out.replace(/^( {0,3})>/, "$1\\>");
      } else if (/^ {0,3}[-*+](?:\s|$)/.test(out)) {
        out = out.replace(/^( {0,3})([-*+])/, "$1\\$2");
      } else if (/^ {0,3}\d+[.)](?:\s|$)/.test(out)) {
        out = out.replace(/^( {0,3}\d+)([.)])/, "$1\\$2");
      } else if (/^ {0,3}(?:===+|---+)\s*$/.test(out)) {
        out = out.replace(/^( {0,3})([=-])/, "$1\\$2");
      }
      return out;
    })
    .join("\n");
};

const normalizeInterestItem = (raw: string): string =>
  raw
    .replaceAll("\0", "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

export const buildInitialProfileMd = (input: {
  bio?: string | null;
  interests?: readonly string[] | null;
}): string => {
  const intro = escapeProfilePlainText(input.bio ?? "").trim();

  const seen = new Set<string>();
  const interestLines: string[] = [];
  for (const raw of input.interests ?? []) {
    const normalized = normalizeInterestItem(raw);
    if (!normalized) continue;
    const bounded = normalized.slice(0, MAX_PROFILE_INTEREST_LENGTH).trim();
    if (!bounded || seen.has(bounded)) continue;
    seen.add(bounded);
    const escaped = escapeProfilePlainText(bounded).replace(/[\r\n]+/g, " ");
    interestLines.push(`- ${escaped}`);
    if (interestLines.length >= MAX_PROFILE_INTERESTS) break;
  }

  const introBlock = intro ? `\n${intro}\n` : "\n";
  const interestsBlock = interestLines.length > 0 ? `\n${interestLines.join("\n")}\n` : "\n";

  return `# ${PROFILE_TITLE}\n\n## ${PROFILE_SECTION_INTRO}\n${introBlock}\n## ${PROFILE_SECTION_INTERESTS}\n${interestsBlock}\n## ${PROFILE_SECTION_OBSERVATIONS}\n`;
};

interface FenceMarker {
  char: "`" | "~";
  length: number;
}

const matchOpeningFence = (line: string): FenceMarker | null => {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const run = match[1]!;
  const char = run[0] as "`" | "~";
  // Per CommonMark, backtick fence info strings may not contain backticks.
  if (char === "`" && line.slice(match[0].length).includes("`")) return null;
  return { char, length: run.length };
};

const isClosingFence = (line: string, open: FenceMarker): boolean => {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const run = match[1]!;
  return run[0] === open.char && run.length >= open.length;
};

const parseH1Heading = (line: string): string | null => {
  const match = /^ {0,3}#(?!#)(?:\s+(.*?))?(?:\s+#+)?[ \t]*$/.exec(line);
  if (!match) return null;
  return (match[1] ?? "").trim();
};

const parseH2Heading = (line: string): string | null => {
  const match = /^ {0,3}##(?!#)(?:\s+(.*?))?(?:\s+#+)?[ \t]*$/.exec(line);
  if (!match) return null;
  return (match[1] ?? "").trim();
};

const invalidProfile = (message: string): ApiError =>
  new ApiError(400, "INVALID_PROFILE_MD", message);

export interface ParsedProfileMd {
  introduction: string;
  interests: string[];
  observations: string;
  rawSections: {
    introduction: string | null;
    interests: string | null;
    observations: string | null;
  };
}

export const parseProfileMd = (
  content: string,
  options?: { strictStructure?: boolean },
): ParsedProfileMd => {
  const strictStructure = options?.strictStructure === true;
  const lines = normalizeNewlines(content).split("\n");

  let fence: FenceMarker | null = null;
  let currentSection: CanonicalSectionKey | null = null;
  let sawProfileTitle = false;

  const seenHeadings = new Set<string>();
  const seenCanonical = new Set<CanonicalSectionKey>();
  const sectionLines: Record<CanonicalSectionKey, string[]> = {
    introduction: [],
    interests: [],
    observations: [],
  };
  const activeInterestLines: string[] = [];

  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence)) {
        fence = null;
      }
      if (currentSection) sectionLines[currentSection].push(line);
      continue;
    }

    if (line.trimStart().startsWith(SOURCE_PREFIX)) {
      continue;
    }

    const openFence = matchOpeningFence(line);
    if (openFence) {
      fence = openFence;
      if (currentSection) sectionLines[currentSection].push(line);
      continue;
    }

    const h1 = parseH1Heading(line);
    if (h1 !== null) {
      if (h1 === PROFILE_TITLE) {
        if (sawProfileTitle) {
          throw invalidProfile(`PROFILE.md 包含重复标题：# ${PROFILE_TITLE}`);
        }
        sawProfileTitle = true;
      }
      currentSection = null;
      continue;
    }

    const h2 = parseH2Heading(line);
    if (h2 !== null) {
      if (!h2) {
        throw invalidProfile("PROFILE.md 包含空的二级标题");
      }
      if (seenHeadings.has(h2)) {
        throw invalidProfile(`PROFILE.md 包含重复章节标题：## ${h2}`);
      }
      seenHeadings.add(h2);
      const key = HEADING_TO_KEY.get(h2) ?? null;
      if (key) seenCanonical.add(key);
      currentSection = key;
      continue;
    }

    if (currentSection) {
      sectionLines[currentSection].push(line);
      if (currentSection === "interests") {
        activeInterestLines.push(line);
      }
    }
  }

  if (strictStructure) {
    for (const heading of PROFILE_CANONICAL_HEADINGS) {
      const key = HEADING_TO_KEY.get(heading)!;
      if (!seenCanonical.has(key)) {
        throw invalidProfile(`PROFILE.md 缺少必要章节：## ${heading}`);
      }
    }
  }

  const interests: string[] = [];
  const seenInterests = new Set<string>();
  for (const line of activeInterestLines) {
    if (line.trim().length === 0) continue;
    const match = /^- (.+)$/.exec(line);
    if (!match) {
      throw invalidProfile("「明确兴趣」章节仅允许 `- 条目` 格式的列表行");
    }
    const item = match[1]!.trim();
    if (!item) {
      throw invalidProfile("「明确兴趣」章节存在空条目");
    }
    if (item.length > MAX_PROFILE_INTEREST_LENGTH) {
      throw invalidProfile(`「明确兴趣」每项不能超过 ${MAX_PROFILE_INTEREST_LENGTH} 字`);
    }
    if (seenInterests.has(item)) continue;
    seenInterests.add(item);
    interests.push(item);
    if (interests.length > MAX_PROFILE_INTERESTS) {
      throw invalidProfile(`「明确兴趣」最多保留 ${MAX_PROFILE_INTERESTS} 项`);
    }
  }

  const rawSections: ParsedProfileMd["rawSections"] = {
    introduction: seenCanonical.has("introduction")
      ? sectionLines.introduction.join("\n").trim()
      : null,
    interests: seenCanonical.has("interests") ? sectionLines.interests.join("\n").trim() : null,
    observations: seenCanonical.has("observations")
      ? sectionLines.observations.join("\n").trim()
      : null,
  };

  return {
    introduction: rawSections.introduction ?? "",
    interests,
    observations: rawSections.observations ?? "",
    rawSections,
  };
};

interface SectionSplit {
  beforeObs: string;
  obsBody: string;
  afterObs: string;
}

const splitAtObservationsSection = (strippedMd: string): SectionSplit | null => {
  const lines = strippedMd.split("\n");
  let fence: FenceMarker | null = null;
  let obsHeadingIdx = -1;
  let obsEndIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const openFence = matchOpeningFence(line);
    if (openFence) {
      fence = openFence;
      continue;
    }
    const h2 = parseH2Heading(line);
    if (h2 === null) continue;
    if (obsHeadingIdx === -1) {
      if (h2 === PROFILE_SECTION_OBSERVATIONS) {
        obsHeadingIdx = i;
      }
    } else {
      obsEndIdx = i;
      break;
    }
  }

  if (obsHeadingIdx === -1) return null;
  return {
    beforeObs: lines.slice(0, obsHeadingIdx + 1).join("\n"),
    obsBody: lines.slice(obsHeadingIdx + 1, obsEndIdx).join("\n"),
    afterObs: lines.slice(obsEndIdx).join("\n"),
  };
};

const nonEmptyLines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, idx) => item === b[idx]);

export type ProfileUpdateValidation = { ok: true } | { ok: false; reason: string };

/**
 * Ensures non-owner actors (`agent`, `dreaming`, `memory_import`) only append
 * new observation lines under `## Bot 观察`, preserving `# 我对你的了解`,
 * `## 自我介绍`, `## 明确兴趣`, any other existing sections, and all existing
 * observation lines verbatim.
 */
export const validateAgentProfileUpdate = (
  prevMd: string,
  nextMd: string,
): ProfileUpdateValidation => {
  const prevClean = stripSourceAnnotation(prevMd);
  const nextClean = stripSourceAnnotation(nextMd);

  let prevParsed: ParsedProfileMd;
  let nextParsed: ParsedProfileMd;
  try {
    prevParsed = parseProfileMd(prevClean, { strictStructure: false });
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "原 PROFILE.md 结构无效",
    };
  }
  try {
    nextParsed = parseProfileMd(nextClean, { strictStructure: true });
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "更新后的 PROFILE.md 结构无效",
    };
  }

  const prevSplit = splitAtObservationsSection(prevClean);
  if (!prevSplit) {
    return { ok: false, reason: "原 PROFILE.md 缺少 ## Bot 观察章节，拒绝自动覆写" };
  }
  const nextSplit = splitAtObservationsSection(nextClean);
  if (!nextSplit) {
    return { ok: false, reason: "更新后的 PROFILE.md 缺少 ## Bot 观察章节" };
  }

  if (prevSplit.beforeObs.trimEnd() !== nextSplit.beforeObs.trimEnd()) {
    return { ok: false, reason: "仅允许增补 ## Bot 观察，不得修改标题、自我介绍或明确兴趣" };
  }
  if (prevSplit.afterObs.trimEnd() !== nextSplit.afterObs.trimEnd()) {
    return { ok: false, reason: "仅允许增补 ## Bot 观察，不得新增或改动其他章节" };
  }
  if (
    prevParsed.introduction !== nextParsed.introduction ||
    !arraysEqual(prevParsed.interests, nextParsed.interests)
  ) {
    return { ok: false, reason: "不得修改主人维护的自我介绍或明确兴趣" };
  }

  const prevObsLines = nonEmptyLines(prevSplit.obsBody);
  const nextObsLines = nonEmptyLines(nextSplit.obsBody);
  if (nextObsLines.length < prevObsLines.length) {
    return { ok: false, reason: "不得删除 ## Bot 观察中已有的内容" };
  }
  for (let i = 0; i < prevObsLines.length; i++) {
    if (nextObsLines[i] !== prevObsLines[i]) {
      return { ok: false, reason: "不得替换或重排 ## Bot 观察中已有的内容，仅允许增量追加" };
    }
  }

  return { ok: true };
};

export const isSeedProfileMd = (contentMd: string): boolean =>
  normalizeNewlines(contentMd) === normalizeNewlines(DEFAULT_PROFILE_MD);

export interface ProfileSummary {
  version: number;
  interests: string[];
  introduction: string;
  observations: string;
  promptText: string;
}

export const formatProfileSummary = (parsed: ParsedProfileMd, version: number): ProfileSummary => {
  const interestsBlock =
    parsed.interests.length > 0
      ? `## ${PROFILE_SECTION_INTERESTS}\n${parsed.interests.map((item) => `- ${item}`).join("\n")}`
      : `## ${PROFILE_SECTION_INTERESTS}\n（无）`;

  const blocks: string[] = [interestsBlock];
  let remaining = Math.max(0, PROFILE_SUMMARY_MAX_CHARS - interestsBlock.length);

  const introText = parsed.introduction.trim();
  if (introText.length > 0) {
    const prefix = `## ${PROFILE_SECTION_INTRO}\n`;
    const overhead = 2 + prefix.length;
    if (remaining > overhead) {
      const clipped = truncate(introText, remaining - overhead);
      const block = `${prefix}${clipped}`;
      blocks.push(block);
      remaining -= 2 + block.length;
    }
  }

  const obsText = parsed.observations.trim();
  if (obsText.length > 0) {
    const prefix = `## ${PROFILE_SECTION_OBSERVATIONS}\n`;
    const overhead = 2 + prefix.length;
    if (remaining > overhead) {
      const clipped = truncate(obsText, remaining - overhead);
      const block = `${prefix}${clipped}`;
      blocks.push(block);
    }
  }

  return {
    version,
    interests: [...parsed.interests],
    introduction: parsed.introduction,
    observations: parsed.observations,
    promptText: blocks.join("\n\n"),
  };
};

export const readProfileSummary = async (db: SqliteExecutor): Promise<ProfileSummary> => {
  const row = await db.get<{ content_md: string; version: number }>(
    `SELECT content_md, version FROM memory_files WHERE path = ?`,
    "PROFILE.md",
  );
  if (!row) {
    return formatProfileSummary(
      {
        introduction: "",
        interests: [],
        observations: "",
        rawSections: { introduction: null, interests: null, observations: null },
      },
      0,
    );
  }
  const parsed = parseProfileMd(row.content_md, { strictStructure: false });
  return formatProfileSummary(parsed, row.version);
};
