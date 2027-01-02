import type {
  BotUpdate,
  CapabilitiesConfig,
  CapabilityTestRequest,
  ConnectionTestResponse,
  FeishuConfig,
  FeishuConfigUpdate,
  GeneralSettings,
  McpServer,
  McpServerCreateRequest,
  McpServerUpdateRequest,
  MemoryFile,
  ModelConfig,
  ModelConfigUpdate,
  ModelDiscoverRequest,
  ModelDiscoverResponse,
  ModelProbeResponse,
  ModelTestResponse,
  NotificationPreferences,
  OwnerPreferencesUpdate,
  ProfileSettings,
  ProfileSettingsResponse,
  SearchCapability,
  SearchCapabilityUpdate,
  SettingsOverview,
  SettingsUsage,
  SkillItem,
  SkillUpdateRequest,
  SystemStatus,
  SuccessResponse,
} from "@shiguang/shared";
import { request } from "@/lib/api";
export interface GeneralSettingsUpdate
  extends Omit<BotUpdate, "name">, Omit<OwnerPreferencesUpdate, "display_name"> {
  owner_display_name?: OwnerPreferencesUpdate["display_name"];
  bot_name?: BotUpdate["name"];
  notifications?: NotificationPreferences;
}

export const settingsApi = {
  /* Settings (5 groups) */
  settingsOverview: () => request<SettingsOverview>("/api/settings/overview"),
  updateGeneralSettings: (body: GeneralSettingsUpdate) =>
    request<GeneralSettings>("/api/settings/general", { method: "PUT", body }),

  modelConfig: () => request<ModelConfig>("/api/settings/model"),
  updateModelConfig: (body: ModelConfigUpdate) =>
    request<ModelConfig>("/api/settings/model", { method: "PUT", body }),
  discoverModels: (body: ModelDiscoverRequest = {}) =>
    request<ModelDiscoverResponse>("/api/settings/model/discover", { method: "POST", body }),
  testModel: (body: ModelConfigUpdate = {}) =>
    request<ModelTestResponse>("/api/settings/model/test", { method: "POST", body }),
  probeModel: () => request<ModelProbeResponse>("/api/settings/model/probe", { method: "POST" }),
  settingsUsage: () => request<SettingsUsage>("/api/settings/usage"),
  systemStatus: () => request<SystemStatus>("/api/settings/system-status"),
  profileSettings: () => request<ProfileSettingsResponse>("/api/profile"),
  updateProfileSettings: (input: ProfileSettings) =>
    request<ProfileSettingsResponse>("/api/profile", { method: "PUT", body: input }),

  capabilitiesOverview: async (): Promise<CapabilitiesConfig> => {
    const overview = await request<SettingsOverview>("/api/settings/overview");
    return overview.capabilities;
  },
  updateSearchCapability: (body: SearchCapabilityUpdate) =>
    request<SearchCapability>("/api/settings/capabilities/search", { method: "PUT", body }),
  updateFeishuCapability: (body: FeishuConfigUpdate) =>
    request<FeishuConfig>("/api/settings/capabilities/feishu", { method: "PUT", body }),

  listMcpServers: () => request<{ items: McpServer[] }>("/api/settings/capabilities/mcp"),
  createMcpServer: (body: McpServerCreateRequest) =>
    request<McpServer>("/api/settings/capabilities/mcp", { method: "POST", body }),
  updateMcpServer: (id: string, body: McpServerUpdateRequest) =>
    request<McpServer>(`/api/settings/capabilities/mcp/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body,
    }),
  deleteMcpServer: (id: string) =>
    request<SuccessResponse>(`/api/settings/capabilities/mcp/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listSkills: () => request<{ items: SkillItem[] }>("/api/settings/capabilities/skills"),
  updateSkill: (id: string, body: SkillUpdateRequest) =>
    request<SkillItem>(`/api/settings/capabilities/skills/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body,
    }),

  testCapability: (body: CapabilityTestRequest, signal?: AbortSignal) =>
    request<ConnectionTestResponse>("/api/settings/capabilities/test", {
      method: "POST",
      cache: "no-store",
      body,
      signal,
    }),

  soul: () => request<MemoryFile>("/api/settings/soul"),
  saveSoul: (contentMd: string, expectedVersion: number) =>
    request<{ file: MemoryFile }>("/api/settings/soul", {
      method: "PUT",
      body: { content_md: contentMd, expected_version: expectedVersion },
    }),
};
