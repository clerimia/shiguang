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
export const SOURCE_PREFIX = "<!-- shiguang source:";

export const DEFAULT_PROFILE_MD = `# ${PROFILE_TITLE}\n\n## ${PROFILE_SECTION_INTRO}\n\n## ${PROFILE_SECTION_INTERESTS}\n\n## ${PROFILE_SECTION_OBSERVATIONS}\n`;

export type ProfileSectionKey = "introduction" | "interests" | "observations";

export const PROFILE_HEADING_TO_KEY: ReadonlyMap<string, ProfileSectionKey> = new Map([
  [PROFILE_SECTION_INTRO, "introduction"],
  [PROFILE_SECTION_INTERESTS, "interests"],
  [PROFILE_SECTION_OBSERVATIONS, "observations"],
]);

export class ProfileMdParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileMdParseError";
  }
}

export const normalizeProfileNewlines = (value: string): string =>
  value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

export const stripSourceAnnotation = (content: string): string =>
  normalizeProfileNewlines(content)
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
  const sanitized = normalizeProfileNewlines(text)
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

export const normalizeProfileInterestItem = (raw: string): string =>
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
    const normalized = normalizeProfileInterestItem(raw);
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

export interface FenceMarker {
  char: "`" | "~";
  length: number;
}

export const matchOpeningFence = (line: string): FenceMarker | null => {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  const run = match?.[1];
  if (!match || !run) return null;
  const char = run[0] === "`" ? "`" : "~";
  // Per CommonMark, backtick fence info strings may not contain backticks.
  if (char === "`" && line.slice(match[0].length).includes("`")) return null;
  return { char, length: run.length };
};

export const isClosingFence = (line: string, open: FenceMarker): boolean => {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  const run = match?.[1];
  if (!run) return false;
  return run[0] === open.char && run.length >= open.length;
};

export const parseH1Heading = (line: string): string | null => {
  const match = /^ {0,3}#(?!#)(?:\s+(.*?))?(?:\s+#+)?[ \t]*$/.exec(line);
  if (!match) return null;
  return (match[1] ?? "").trim();
};

export const parseH2Heading = (line: string): string | null => {
  const match = /^ {0,3}##(?!#)(?:\s+(.*?))?(?:\s+#+)?[ \t]*$/.exec(line);
  if (!match) return null;
  return (match[1] ?? "").trim();
};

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
  const lines = normalizeProfileNewlines(content).split("\n");

  let fence: FenceMarker | null = null;
  let currentSection: ProfileSectionKey | null = null;
  let sawProfileTitle = false;

  const seenHeadings = new Set<string>();
  const seenCanonical = new Set<ProfileSectionKey>();
  const sectionLines: Record<ProfileSectionKey, string[]> = {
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
          throw new ProfileMdParseError(`PROFILE.md 包含重复标题：# ${PROFILE_TITLE}`);
        }
        sawProfileTitle = true;
      }
      currentSection = null;
      continue;
    }

    const h2 = parseH2Heading(line);
    if (h2 !== null) {
      if (!h2) {
        throw new ProfileMdParseError("PROFILE.md 包含空的二级标题");
      }
      if (seenHeadings.has(h2)) {
        throw new ProfileMdParseError(`PROFILE.md 包含重复章节标题：## ${h2}`);
      }
      seenHeadings.add(h2);
      const key = PROFILE_HEADING_TO_KEY.get(h2) ?? null;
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
      const key = PROFILE_HEADING_TO_KEY.get(heading);
      if (!key || !seenCanonical.has(key)) {
        throw new ProfileMdParseError(`PROFILE.md 缺少必要章节：## ${heading}`);
      }
    }
  }

  const interests: string[] = [];
  const seenInterests = new Set<string>();
  for (const line of activeInterestLines) {
    if (line.trim().length === 0) continue;
    const match = /^- (.+)$/.exec(line);
    const rawItem = match?.[1];
    if (rawItem === undefined) {
      throw new ProfileMdParseError("「明确兴趣」章节仅允许 `- 条目` 格式的列表行");
    }
    const item = rawItem.trim();
    if (!item) {
      throw new ProfileMdParseError("「明确兴趣」章节存在空条目");
    }
    if (item.length > MAX_PROFILE_INTEREST_LENGTH) {
      throw new ProfileMdParseError(`「明确兴趣」每项不能超过 ${MAX_PROFILE_INTEREST_LENGTH} 字`);
    }
    if (seenInterests.has(item)) continue;
    seenInterests.add(item);
    interests.push(item);
    if (interests.length > MAX_PROFILE_INTERESTS) {
      throw new ProfileMdParseError(`「明确兴趣」最多保留 ${MAX_PROFILE_INTERESTS} 项`);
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

export const isSeedProfileMd = (contentMd: string): boolean =>
  normalizeProfileNewlines(contentMd) === normalizeProfileNewlines(DEFAULT_PROFILE_MD);
