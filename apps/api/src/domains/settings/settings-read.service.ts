import type {
  Bot,
  CapabilitiesConfig,
  CostTier,
  FeishuConfig,
  GeneralSettings,
  MachineNode,
  McpServer,
  ModelConfig,
  ModelTier,
  NotificationPreferences,
  OwnerProfile,
  ProfileSettingsResponse,
  SearchCapability,
  SettingsOverview,
  SettingsUsage,
  SkillItem,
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
  readSearchCapability: () => Promise<SearchCapability>;
  readFeishuConfig: () => Promise<FeishuConfig>;
  listMcpServers: () => Promise<McpServer[]>;
  listSkills: () => Promise<SkillItem[]>;
  listMachines: () => Promise<MachineNode[]>;
}

/**
 * 设置域只读聚合服务：统一收拢档案档位读取、通用设置、能力五路聚合（含 primary 选择）
 * 与设置页四组概览，仅接收底层只读窄端口，避免重复规则或回调整套 DO RPC。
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

  async getCapabilitiesConfig(): Promise<CapabilitiesConfig> {
    await this.deps.ensureReady();
    return this.readCapabilitiesInternal();
  }

  async getSettingsOverview(): Promise<SettingsOverview> {
    await this.deps.ensureReady();
    // 与单项 RPC 共用内部聚合与底层只读端口，保留六路并发且避免重复 await ready。
    const [sessionVersion, modelConfig, profile, usage, capabilities, general] = await Promise.all([
      this.deps.readSessionVersion(),
      this.deps.readModelConfig(),
      this.readProfileSettings(),
      this.deps.readSettingsUsage(),
      this.readCapabilitiesInternal(),
      this.readGeneralSettingsInternal(),
    ]);
    return {
      account: { auth_mode: "passcode", session_version: sessionVersion },
      model: { config: modelConfig, profile, usage },
      capabilities,
      general,
    };
  }

  private async readCapabilitiesInternal(): Promise<CapabilitiesConfig> {
    const [search, feishu, mcpServers, skills, machines] = await Promise.all([
      this.deps.readSearchCapability(),
      this.deps.readFeishuConfig(),
      this.deps.listMcpServers(),
      this.deps.listSkills(),
      this.deps.listMachines(),
    ]);
    const machine = machines.find((node) => node.role === "primary") ?? null;
    return { search, feishu, mcp_servers: mcpServers, skills, machine, machines };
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
