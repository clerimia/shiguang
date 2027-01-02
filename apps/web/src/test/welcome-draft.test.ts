import { buildProfileMarkdown, type Bootstrap, type ModelConfig } from "@shiguang/shared";
import { describe, expect, it } from "vitest";
import {
  appendCustomInterest,
  buildDraftProfileMarkdown,
  buildOnboardingCompletePayload,
  buildReviewGeneralSettingsPayload,
  canAdvanceWelcomeScreen,
  createInitialWelcomeDraft,
  getAvatarLabel,
  isVerifiedRealModel,
  mergeBootstrapIntoDraft,
  mergeLoadedProfileIntoDraft,
  pickRandomBotName,
  pickRandomPresetAvatarId,
  resolveWelcomeNextLabel,
  sanitizeProfileTopic,
  selectPresetAvatar,
  toggleDraftInterest,
} from "../components/welcome/welcome-draft";

const now = "2026-12-27T12:00:00.000Z";

const makeBootstrap = (overrides: Partial<Bootstrap> = {}): Bootstrap => ({
  owner: { display_name: "林岚", font_scale: "normal", updated_at: now },
  bot: {
    name: "阿澜",
    avatar_url: "https://example.test/avatar.png",
    briefing_time: "07:30",
    evening_briefing_time: "21:00",
    timezone: "Asia/Shanghai",
    created_at: now,
    updated_at: now,
  },
  needs_onboarding: true,
  onboarding_status: "pending",
  server_time: now,
  ...overrides,
});

const readyModel: ModelConfig = {
  availability: "ready",
  provider: "openai",
  configured: true,
  source: "env",
  base_url: "https://example.test/v1",
  model: "demo",
  masked_key: null,
  daily_token_budget: null,
  thinking_level: null,
  tier_models: { fast: "", balanced: "", deep: "" },
};

describe("welcome-draft", () => {
  it("sanitizes custom topics, builds profile markdown, and resolves avatar labels", () => {
    expect(sanitizeProfileTopic("  #独立*[开发]_\n  AI>  ")).toBe("独立开发   AI");
    expect(
      buildDraftProfileMarkdown({
        bio: "第一行\n第二行",
        interests: ["摄影", "阅读"],
      }),
    ).toBe(
      buildProfileMarkdown({
        introduction: "第一行 第二行",
        interests: ["摄影", "阅读"],
      }),
    );
    expect(getAvatarLabel({ kind: "preset", id: "0" })).toBe("小狐");
    expect(getAvatarLabel({ kind: "preset", id: "12" })).toBe("小狐");
    expect(getAvatarLabel({ kind: "upload", id: "img-1" })).toBe("自选头像");
    expect(pickRandomBotName(() => 0)).toBe("阿澜");
    expect(pickRandomPresetAvatarId(() => 0.5)).toBe("6");
  });

  it("merges bootstrap values without overriding user edits or selected avatar", () => {
    const initial = createInitialWelcomeDraft();
    const merged = mergeBootstrapIntoDraft(initial, makeBootstrap());
    expect(merged.ownerName).toBe("林岚");
    expect(merged.botName).toBe("阿澜");
    expect(merged.avatar).toEqual({ kind: "upload", id: "https://example.test/avatar.png" });
    expect(merged.avatarUrl).toBe("https://example.test/avatar.png");

    const edited = {
      ...initial,
      ownerName: "小满",
      botName: "青禾",
      avatar: { kind: "preset" as const, id: "2" },
      avatarUrl: "blob:local",
      interests: ["电影"],
    };
    const kept = mergeBootstrapIntoDraft(edited, makeBootstrap());
    expect(kept.ownerName).toBe("小满");
    expect(kept.botName).toBe("青禾");
    expect(kept.avatar).toEqual({ kind: "preset", id: "2" });
    expect(kept.avatarUrl).toBe("blob:local");
    expect(kept.interests).toEqual(["电影"]);
  });

  it("merges loaded PROFILE.md according to updated_by ownership", () => {
    const initial = createInitialWelcomeDraft();
    const preserved = mergeLoadedProfileIntoDraft(initial, {
      updated_by: "user",
      version: 3,
      content_md: "# 手动画像",
    });
    expect(preserved).toMatchObject({
      profileVersion: 3,
      profileMode: "preserve",
      profileText: "# 手动画像",
    });

    const systemMd = buildProfileMarkdown({
      introduction: "喜欢散步",
      interests: ["旅行", "摄影"],
    });
    const hydrated = mergeLoadedProfileIntoDraft(initial, {
      updated_by: "system",
      version: 2,
      content_md: systemMd,
    });
    expect(hydrated.profileVersion).toBe(2);
    expect(hydrated.bio).toBe("喜欢散步");
    expect(hydrated.interests).toEqual(["旅行", "摄影"]);

    const withDraftEdits = { ...initial, bio: "已有简介", interests: ["音乐"] };
    const nonDestructive = mergeLoadedProfileIntoDraft(withDraftEdits, {
      updated_by: "system",
      version: 4,
      content_md: systemMd,
    });
    expect(nonDestructive.profileVersion).toBe(4);
    expect(nonDestructive.bio).toBe("已有简介");
    expect(nonDestructive.interests).toEqual(["音乐"]);
  });

  it("toggles and appends interests with deduplication and max cap of 8", () => {
    expect(toggleDraftInterest(["摄影"], "摄影")).toEqual([]);
    const eight = ["1", "2", "3", "4", "5", "6", "7", "8"];
    expect(toggleDraftInterest(eight, "9")).toEqual(eight);
    expect(toggleDraftInterest(["摄影"], "阅读")).toEqual(["摄影", "阅读"]);

    expect(appendCustomInterest(["摄影"], "  #摄影  ")).toEqual({
      interests: ["摄影"],
      added: false,
    });
    expect(appendCustomInterest(["摄影"], "  ###  ")).toEqual({
      interests: ["摄影"],
      added: false,
    });
    expect(appendCustomInterest(["摄影"], "  *咖啡* ")).toEqual({
      interests: ["摄影", "咖啡"],
      added: true,
    });
    expect(appendCustomInterest(eight, "咖啡")).toEqual({
      interests: eight,
      added: true,
    });
  });

  it("evaluates real model readiness and step progression labels", () => {
    expect(isVerifiedRealModel(readyModel)).toBe(true);
    expect(isVerifiedRealModel(undefined)).toBe(false);
    expect(isVerifiedRealModel({ ...readyModel, provider: "mock" })).toBe(false);
    expect(isVerifiedRealModel({ ...readyModel, configured: false })).toBe(false);
    expect(isVerifiedRealModel({ ...readyModel, availability: "unverified" })).toBe(false);

    expect(canAdvanceWelcomeScreen(0, { ownerName: "   " })).toBe(false);
    expect(canAdvanceWelcomeScreen(0, { ownerName: "小满" })).toBe(true);
    expect(canAdvanceWelcomeScreen(1, { ownerName: "" })).toBe(true);

    const empty = { interests: [], bio: "  " };
    const filled = { interests: ["摄影"], bio: "" };
    expect(resolveWelcomeNextLabel(0, empty, false)).toBe("继续");
    expect(resolveWelcomeNextLabel(3, empty, false)).toBe("跳过这一步");
    expect(resolveWelcomeNextLabel(3, filled, false)).toBe("继续");
    expect(resolveWelcomeNextLabel(4, empty, false)).toBe("稍后设置");
    expect(resolveWelcomeNextLabel(5, empty, false)).toBe("以后再说");
    expect(resolveWelcomeNextLabel(7, empty, false)).toBe("开始");
    expect(resolveWelcomeNextLabel(7, empty, true)).toBe("保存");
  });

  it("builds onboarding complete payloads and preserves DEF-01 review avatar omission", () => {
    const draft = {
      ...createInitialWelcomeDraft(),
      ownerName: " 小满 ",
      botName: "  ",
      bio: "热爱清晨",
      interests: ["摄影"],
      profileVersion: 5,
    };
    expect(buildOnboardingCompletePayload(draft)).toEqual({
      action: "complete",
      user_display_name: "小满",
      bot_name: "拾光",
      avatar: { kind: "preset", id: "0" },
      profile: {
        mode: "initialize",
        expected_version: 5,
        content_md: buildDraftProfileMarkdown(draft),
      },
    });
    expect(buildOnboardingCompletePayload({ ...draft, profileMode: "preserve" })).toMatchObject({
      action: "complete",
      profile: { mode: "preserve" },
    });

    const uploaded = {
      ...draft,
      avatar: { kind: "upload" as const, id: "img-9" },
      avatarUrl: "https://example.test/img-9.png",
    };
    expect(buildReviewGeneralSettingsPayload(uploaded)).toEqual({
      owner_display_name: "小满",
      bot_name: "拾光",
      avatar_url: "https://example.test/img-9.png",
    });

    // DEF-01 边界：选择预设头像会清空 avatarUrl，review 模式提交保持省略 avatar_url。
    const presetSelected = selectPresetAvatar(uploaded, "3");
    expect(presetSelected.avatar).toEqual({ kind: "preset", id: "3" });
    expect(presetSelected.avatarUrl).toBeNull();
    expect(buildReviewGeneralSettingsPayload(presetSelected)).toEqual({
      owner_display_name: "小满",
      bot_name: "拾光",
    });
  });
});
