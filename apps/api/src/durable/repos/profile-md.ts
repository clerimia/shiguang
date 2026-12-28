import {
  buildInitialProfileMd,
  escapeProfilePlainText,
  isClosingFence,
  isSeedProfileMd,
  matchOpeningFence,
  MAX_PROFILE_INTEREST_LENGTH,
  MAX_PROFILE_INTERESTS,
  parseH1Heading,
  parseH2Heading,
  parseProfileMd as parseProfileMdShared,
  PROFILE_CANONICAL_HEADINGS,
  PROFILE_SECTION_INTERESTS,
  PROFILE_SECTION_INTRO,
  PROFILE_SECTION_OBSERVATIONS,
  PROFILE_TITLE,
  ProfileMdParseError,
  SOURCE_PREFIX,
  stripSourceAnnotation,
  type FenceMarker,
  type ParsedProfileMd,
} from "@shiguang/shared";
import { ApiError } from "../../lib/errors";
import { truncate } from "../../lib/text";
import type { SqliteExecutor } from "../sqlite";

export {
  buildInitialProfileMd,
  escapeProfilePlainText,
  isSeedProfileMd,
  MAX_PROFILE_INTEREST_LENGTH,
  MAX_PROFILE_INTERESTS,
  PROFILE_CANONICAL_HEADINGS,
  PROFILE_SECTION_INTERESTS,
  PROFILE_SECTION_INTRO,
  PROFILE_SECTION_OBSERVATIONS,
  PROFILE_TITLE,
  SOURCE_PREFIX,
  stripSourceAnnotation,
  type ParsedProfileMd,
};

export const PROFILE_SUMMARY_MAX_CHARS = 1500;

export const parseProfileMd = (
  content: string,
  options?: { strictStructure?: boolean },
): ParsedProfileMd => {
  try {
    return parseProfileMdShared(content, options);
  } catch (error) {
    if (error instanceof ProfileMdParseError) {
      throw new ApiError(400, "INVALID_PROFILE_MD", error.message);
    }
    throw error;
  }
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
    const line = lines[i];
    if (line === undefined) continue;
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const openFence = matchOpeningFence(line);
    if (openFence) {
      fence = openFence;
      continue;
    }
    const h1 = parseH1Heading(line);
    if (h1 !== null) {
      if (obsHeadingIdx !== -1) {
        obsEndIdx = i;
        break;
      }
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
