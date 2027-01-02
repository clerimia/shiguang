import type { GeneralSettingsUpdate } from "@/features/settings";
import {
  buildProfileMarkdown,
  parseProfileMarkdown,
  type AvatarSelection,
  type Bootstrap,
  type MemoryFile,
  type ModelConfig,
  type OnboardingCompleteRequest,
} from "@shiguang/shared";

export const WELCOME_TOTAL_SCREENS = 8;
export const DEFAULT_BOT_NAME = "拾光";
export const MAX_INTERESTS = 8;

export const BOT_NAME_SUGGESTIONS = [
  "阿澜",
  "知夏",
  "松子",
  "小满",
  "闻溪",
  "青禾",
  "星野",
  DEFAULT_BOT_NAME,
] as const;

export const TOPICS = [
  "摄影",
  "人工智能",
  "美食",
  "旅行",
  "阅读",
  "独立开发",
  "电影",
  "运动",
  "音乐",
  "宠物",
  "理财",
  "艺术",
  "生活",
  "科学",
  "游戏",
  "职业成长",
];

export const AVATARS = [
  "小狐",
  "黑猫",
  "白兔",
  "小犬",
  "小熊",
  "小鸟",
  "山间",
  "海湾",
  "云霞",
  "林间",
  "暮色",
  "初阳",
];

export type WelcomeDraft = {
  ownerName: string;
  botName: string;
  avatar: AvatarSelection;
  avatarUrl: string | null;
  interests: string[];
  bio: string;
  profileText: string;
  profileVersion: number;
  profileMode: "initialize" | "preserve";
  modelConnected: boolean;
  machineRole?: "primary" | "server";
};

export function createInitialWelcomeDraft(): WelcomeDraft {
  return {
    ownerName: "",
    botName: DEFAULT_BOT_NAME,
    avatar: { kind: "preset", id: "0" },
    avatarUrl: null,
    interests: [],
    bio: "",
    profileText: "",
    profileVersion: 1,
    profileMode: "initialize",
    modelConnected: false,
  };
}

export const sanitizeProfileTopic = (value: string): string =>
  value
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_#>]/g, "")
    .replace(/\[/g, "")
    .replace(/\]/g, "")
    .trim();

export const buildDraftProfileMarkdown = (draft: Pick<WelcomeDraft, "interests" | "bio">): string =>
  buildProfileMarkdown({
    introduction: draft.bio.replace(/[\r\n]+/g, " "),
    interests: draft.interests,
  });

export const getAvatarLabel = (avatar: AvatarSelection): string =>
  avatar.kind === "preset" ? (AVATARS[Number(avatar.id) % AVATARS.length] ?? "拾光") : "自选头像";

export const pickRandomBotName = (random: () => number = Math.random): string =>
  BOT_NAME_SUGGESTIONS[Math.floor(random() * BOT_NAME_SUGGESTIONS.length)] ?? DEFAULT_BOT_NAME;

export const pickRandomPresetAvatarId = (random: () => number = Math.random): string =>
  String(Math.floor(random() * AVATARS.length));

export function selectPresetAvatar(current: WelcomeDraft, id: string): WelcomeDraft {
  return {
    ...current,
    avatar: { kind: "preset", id },
    // DEF-01 边界：保持现状清空 avatarUrl，review 模式提交时会省略 avatar_url，留待单独修复。
    avatarUrl: null,
  };
}

export function mergeBootstrapIntoDraft(current: WelcomeDraft, bootstrap: Bootstrap): WelcomeDraft {
  return {
    ...current,
    ownerName: current.ownerName || bootstrap.owner.display_name,
    botName:
      current.botName === DEFAULT_BOT_NAME
        ? bootstrap.bot.name.trim() || DEFAULT_BOT_NAME
        : current.botName,
    avatar:
      current.avatar.kind === "preset" && current.avatar.id === "0" && bootstrap.bot.avatar_url
        ? { kind: "upload", id: bootstrap.bot.avatar_url }
        : current.avatar,
    avatarUrl: current.avatarUrl ?? bootstrap.bot.avatar_url,
    interests: current.interests,
  };
}

export function mergeLoadedProfileIntoDraft(
  current: WelcomeDraft,
  file: Pick<MemoryFile, "updated_by" | "version" | "content_md">,
): WelcomeDraft {
  if (file.updated_by !== "system") {
    return {
      ...current,
      profileVersion: file.version,
      profileMode: "preserve",
      profileText: file.content_md,
    };
  }
  const parsed = parseProfileMarkdown(file.content_md);
  return {
    ...current,
    profileVersion: file.version,
    ...(current.bio.trim() ? {} : { bio: parsed.introduction }),
    ...(current.interests.length > 0 ? {} : { interests: parsed.interests }),
  };
}

export function toggleDraftInterest(interests: string[], topic: string): string[] {
  const selected = interests.includes(topic);
  return selected
    ? interests.filter((item) => item !== topic)
    : interests.length < MAX_INTERESTS
      ? [...interests, topic]
      : interests;
}

export function appendCustomInterest(
  interests: string[],
  rawTopic: string,
): { interests: string[]; added: boolean } {
  const topic = sanitizeProfileTopic(rawTopic);
  if (!topic || interests.includes(topic)) return { interests, added: false };
  return { interests: [...interests, topic].slice(0, MAX_INTERESTS), added: true };
}

export function isVerifiedRealModel(config?: ModelConfig): boolean {
  return Boolean(
    config && config.availability === "ready" && config.configured && config.provider !== "mock",
  );
}

export const canAdvanceWelcomeScreen = (
  screen: number,
  draft: Pick<WelcomeDraft, "ownerName">,
): boolean => screen !== 0 || draft.ownerName.trim().length > 0;

export function resolveWelcomeNextLabel(
  screen: number,
  draft: Pick<WelcomeDraft, "interests" | "bio">,
  review: boolean,
): string {
  if (screen === 7) return review ? "保存" : "开始";
  if (screen === 3 && !draft.interests.length && !draft.bio.trim()) return "跳过这一步";
  if (screen === 4) return "稍后设置";
  if (screen === 5) return "以后再说";
  return "继续";
}

export function buildOnboardingCompletePayload(draft: WelcomeDraft): OnboardingCompleteRequest {
  return {
    action: "complete",
    user_display_name: draft.ownerName.trim(),
    bot_name: draft.botName.trim() || DEFAULT_BOT_NAME,
    avatar: draft.avatar,
    profile:
      draft.profileMode === "preserve"
        ? { mode: "preserve" }
        : {
            mode: "initialize",
            expected_version: draft.profileVersion,
            content_md: draft.profileText || buildDraftProfileMarkdown(draft),
          },
  };
}

export function buildReviewGeneralSettingsPayload(draft: WelcomeDraft): GeneralSettingsUpdate {
  return {
    owner_display_name: draft.ownerName.trim(),
    bot_name: draft.botName.trim() || DEFAULT_BOT_NAME,
    // DEF-01 边界：保持现状，仅在 avatarUrl 非空时写入 avatar_url；预设头像清空 avatarUrl 后会省略该字段。
    ...(draft.avatarUrl ? { avatar_url: draft.avatarUrl } : {}),
  };
}
