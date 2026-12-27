import {
  buildInitialProfileMd,
  DEFAULT_PROFILE_MD,
  escapeProfilePlainText,
  isSeedProfileMd,
  MAX_PROFILE_INTEREST_LENGTH,
  MAX_PROFILE_INTERESTS,
  normalizeProfileInterestItem,
  normalizeProfileNewlines,
  parseProfileMd,
  PROFILE_SECTION_INTERESTS,
  PROFILE_SECTION_INTRO,
  PROFILE_SECTION_OBSERVATIONS,
  PROFILE_TITLE,
  ProfileMdParseError,
  type MemoryFile,
} from "@shiguang/shared";

export {
  escapeProfilePlainText,
  PROFILE_SECTION_INTERESTS,
  PROFILE_SECTION_INTRO,
  PROFILE_SECTION_OBSERVATIONS,
  PROFILE_TITLE,
};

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
export const MAX_INTERESTS = MAX_PROFILE_INTERESTS;
export const MAX_INTEREST_LENGTH = MAX_PROFILE_INTEREST_LENGTH;

export const DEFAULT_PROFILE_SEED_MD = DEFAULT_PROFILE_MD;

export const INSTALLATION_STORAGE_KEY = "shiguang.welcome.installation_id";
const SAFE_INSTALLATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function normalizeNewlines(value: string): string {
  return normalizeProfileNewlines(value);
}

export function normalizeInterest(raw: string): string {
  return normalizeProfileInterestItem(raw).slice(0, MAX_INTEREST_LENGTH).trim();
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

export function buildProfileDraftMd(input: {
  bio?: string | null;
  interests?: readonly string[] | null;
}): string {
  return buildInitialProfileMd(input);
}

export function isUntouchedSeedProfile(file?: MemoryFile | null): boolean {
  if (!file) return false;
  return (
    file.version === 1 && file.updated_by === "system" && isSeedProfileMd(file.content_md)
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
  try {
    const parsed = parseProfileMd(content, { strictStructure: true });
    return {
      ok: true,
      introduction: parsed.introduction,
      interests: parsed.interests,
      observations: parsed.observations,
    };
  } catch (error) {
    if (error instanceof ProfileMdParseError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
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
