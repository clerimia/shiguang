import type {
  Bot,
  CapabilitiesConfig,
  CostTier,
  GeneralSettings,
  ModelConfig,
  ModelTier,
  NotificationPreferences,
  OwnerProfile,
  ProfileSettingsResponse,
  SettingsOverview,
  SettingsUsage,
} from "@shiguang/shared";

export interface SettingsReadServiceDeps {
  ensureReady: () => Promise<void>;
  readSetting: (key: string) => Promise<string | null>;
  readSessionVersion: () => Promise<number>;
  readOwnerProfile: () => Promise<OwnerProfile>;
  readBotProfile: () => Promise<
    Pick<Bot, "name" | "avatar_url" | "briefing_time" | "evening_briefing_time" | "timezone">
  >;
  readNotificationPreferences: () => Promise<NotificationPreferences>;
  readModelConfig: () => Promise<ModelConfig>;
  readSettingsUsage: () => Promise<SettingsUsage>;
  readCapabilities: () => Promise<CapabilitiesConfig>;
}

/**
 * 设置域只读聚合服务：收拢档案档位读取、通用设置与设置页四组概览，
 * 仅接收只读窄端口，避免回调整套 DO RPC 或泄露存储句柄。
 */
export class SettingsReadService {
  constructor(private readonly deps: SettingsReadServiceDeps) {}

  async readProfileSettings(): Promise<ProfileSettingsResponse> {
    const modelTier = await this.deps.readSetting("profile_model_tier");
    const costTier = await this.deps.readSetting("profile_cost_tier");
    return {
      model_tier: (modelTier as ModelTier | null) ?? null,
      cost_tier: (costTier as CostTier | null) ?? null,
    };
  }

  async getGeneralSettings(): Promise<GeneralSettings> {
    await this.deps.ensureReady();
    return this.readGeneralSettingsInternal();
  }

  async getSettingsOverview(): Promise<SettingsOverview> {
    await this.deps.ensureReady();
    // 保留与原 UserHub 一致的六路并发聚合，直接通过底层只读端口取数避免重复 await ready。
    const [sessionVersion, modelConfig, profile, usage, capabilities, general] = await Promise.all([
      this.deps.readSessionVersion(),
      this.deps.readModelConfig(),
      this.readProfileSettings(),
      this.deps.readSettingsUsage(),
      this.deps.readCapabilities(),
      this.readGeneralSettingsInternal(),
    ]);
    return {
      account: { auth_mode: "passcode", session_version: sessionVersion },
      model: { config: modelConfig, profile, usage },
      capabilities,
      general,
    };
  }

  private async readGeneralSettingsInternal(): Promise<GeneralSettings> {
    const [owner, bot, notifications] = await Promise.all([
      this.deps.readOwnerProfile(),
      this.deps.readBotProfile(),
      this.deps.readNotificationPreferences(),
    ]);
    return {
      owner_display_name: owner.display_name,
      bot_name: bot.name,
      avatar_url: bot.avatar_url,
      briefing_time: bot.briefing_time,
      evening_briefing_time: bot.evening_briefing_time,
      timezone: bot.timezone,
      font_scale: owner.font_scale,
      notifications,
    };
  }
}
