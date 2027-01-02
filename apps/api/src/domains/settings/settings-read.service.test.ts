import type {
  FeishuConfig,
  MachineNode,
  McpServer,
  ModelConfig,
  NotificationPreferences,
  SearchCapability,
  SettingsUsage,
  SkillItem,
} from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import { SettingsReadService, type SettingsReadServiceDeps } from "./index";

const NOW_ISO = "2027-01-02T10:00:00.000Z";

const notificationsFixture: NotificationPreferences = {
  foreground_sound: true,
  background_push: false,
  quiet_hours: { enabled: false, start: "23:00", end: "07:00" },
  categories: {
    reply: true,
    briefing: true,
    approval: true,
    task_done: true,
    task_failed: true,
  },
} as unknown as NotificationPreferences;

const modelConfigFixture = {
  provider: "openai",
  base_url: "https://api.example.com/v1",
  model: "gpt-test",
  thinking_level: "medium",
  has_api_key: true,
  availability: "ready",
  reason: null,
  key_source: "config",
  routes: {},
} as unknown as ModelConfig;

const usageFixture = {
  today: { input_tokens: 10, output_tokens: 20, total_tokens: 30, runs: 1 },
  last_7_days: [],
  last_30_days: [],
  daily_token_limit: 100_000,
  held: false,
} as unknown as SettingsUsage;

const searchFixture = {
  enabled: false,
  provider: "tavily",
  has_api_key: false,
  error: null,
} as unknown as SearchCapability;

const feishuFixture = {
  enabled: false,
  has_app_id: false,
  has_app_secret: false,
  has_encrypt_key: false,
  has_verification_token: false,
  error: null,
} as unknown as FeishuConfig;

const mcpFixture = [
  {
    id: "mcp_1",
    name: "Docs",
    url: "https://mcp.example.com",
    transport: "streamable_http",
    enabled: true,
    require_approval: true,
    allowed_tools: [],
    has_auth_header: true,
  },
] as unknown as McpServer[];

const skillsFixture = [{ id: "vps-ops", name: "VPS Ops", enabled: true }] as unknown as SkillItem[];

const machinesFixture = [
  { id: "node_sec", name: "sec", role: "server", enabled: true, status: "offline" },
  { id: "node_pri", name: "pri", role: "primary", enabled: true, status: "online" },
] as unknown as MachineNode[];

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

function createDeps(overrides: Partial<SettingsReadServiceDeps> = {}): SettingsReadServiceDeps {
  return {
    ensureReady: vi.fn(async () => {}),
    readSetting: vi.fn(async (key: string) => {
      if (key === "profile_model_tier") return "balanced";
      if (key === "profile_cost_tier") return "standard";
      return null;
    }),
    readSessionVersion: vi.fn(async () => 3),
    readOwnerProfile: vi.fn(async () => ({
      display_name: "旅人",
      font_scale: "large" as const,
      updated_at: NOW_ISO,
    })),
    readBotProfile: vi.fn(async () => ({
      name: "拾光",
      avatar_url: "avatar://preset/sun",
      briefing_time: "08:00",
      evening_briefing_time: "21:30",
      timezone: "Asia/Shanghai",
    })),
    readNotificationPreferences: vi.fn(async () => notificationsFixture),
    readModelConfig: vi.fn(async () => modelConfigFixture),
    readSettingsUsage: vi.fn(async () => usageFixture),
    readSearchCapability: vi.fn(async () => searchFixture),
    readFeishuConfig: vi.fn(async () => feishuFixture),
    listMcpServers: vi.fn(async () => mcpFixture),
    listSkills: vi.fn(async () => skillsFixture),
    listMachines: vi.fn(async () => machinesFixture),
    ...overrides,
  };
}

describe("SettingsReadService", () => {
  it("reads profile tiers sequentially and defaults missing values to null", async () => {
    const order: string[] = [];
    const deps = createDeps({
      readSetting: vi.fn(async (key: string) => {
        order.push(key);
        return key === "profile_model_tier" ? "deep" : null;
      }),
    });

    const profile = await new SettingsReadService(deps).readProfileSettings();
    expect(order).toEqual(["profile_model_tier", "profile_cost_tier"]);
    expect(profile).toEqual({ model_tier: "deep", cost_tier: null });
  });

  it("short-circuits getGeneralSettings, getCapabilitiesConfig, and getSettingsOverview when ensureReady rejects", async () => {
    const err = new Error("hub not ready");
    const deps = createDeps({
      ensureReady: vi.fn(async () => {
        throw err;
      }),
    });
    const service = new SettingsReadService(deps);

    await expect(service.getGeneralSettings()).rejects.toBe(err);
    await expect(service.getCapabilitiesConfig()).rejects.toBe(err);
    await expect(service.getSettingsOverview()).rejects.toBe(err);

    expect(deps.readSetting).not.toHaveBeenCalled();
    expect(deps.readSessionVersion).not.toHaveBeenCalled();
    expect(deps.readOwnerProfile).not.toHaveBeenCalled();
    expect(deps.readBotProfile).not.toHaveBeenCalled();
    expect(deps.readNotificationPreferences).not.toHaveBeenCalled();
    expect(deps.readModelConfig).not.toHaveBeenCalled();
    expect(deps.readSettingsUsage).not.toHaveBeenCalled();
    expect(deps.readSearchCapability).not.toHaveBeenCalled();
    expect(deps.readFeishuConfig).not.toHaveBeenCalled();
    expect(deps.listMcpServers).not.toHaveBeenCalled();
    expect(deps.listSkills).not.toHaveBeenCalled();
    expect(deps.listMachines).not.toHaveBeenCalled();
  });

  it("aggregates five capability reads with primary selection identically for standalone RPC and overview", async () => {
    const deps = createDeps();
    const service = new SettingsReadService(deps);

    const standalone = await service.getCapabilitiesConfig();
    const overview = await service.getSettingsOverview();

    expect(standalone).toEqual({
      search: searchFixture,
      feishu: feishuFixture,
      mcp_servers: mcpFixture,
      skills: skillsFixture,
      machine: machinesFixture[1],
      machines: machinesFixture,
    });
    expect(overview.capabilities).toEqual(standalone);

    // 无 primary 节点时 machine 必须为 null。
    const noPrimary = await new SettingsReadService(
      createDeps({ listMachines: vi.fn(async () => [machinesFixture[0]!]) }),
    ).getCapabilitiesConfig();
    expect(noPrimary.machine).toBeNull();
    expect(noPrimary.machines).toEqual([machinesFixture[0]]);
  });

  it("starts all overview reads concurrently after ensureReady and maps full 4-group payload", async () => {
    const started: string[] = [];
    const sessionGate = createDeferred<number>();
    const modelGate = createDeferred<ModelConfig>();
    const usageGate = createDeferred<SettingsUsage>();
    const searchGate = createDeferred<SearchCapability>();
    const feishuGate = createDeferred<FeishuConfig>();
    const mcpGate = createDeferred<McpServer[]>();
    const skillsGate = createDeferred<SkillItem[]>();
    const machinesGate = createDeferred<MachineNode[]>();
    const ownerGate = createDeferred<{
      display_name: string;
      font_scale: "normal" | "large";
      updated_at: string;
    }>();

    const deps = createDeps({
      readSessionVersion: vi.fn(async () => {
        started.push("session");
        return sessionGate.promise;
      }),
      readModelConfig: vi.fn(async () => {
        started.push("model");
        return modelGate.promise;
      }),
      readSetting: vi.fn(async (key: string) => {
        started.push(`setting:${key}`);
        return key === "profile_model_tier" ? "fast" : "economy";
      }),
      readSettingsUsage: vi.fn(async () => {
        started.push("usage");
        return usageGate.promise;
      }),
      readSearchCapability: vi.fn(async () => {
        started.push("search");
        return searchGate.promise;
      }),
      readFeishuConfig: vi.fn(async () => {
        started.push("feishu");
        return feishuGate.promise;
      }),
      listMcpServers: vi.fn(async () => {
        started.push("mcp");
        return mcpGate.promise;
      }),
      listSkills: vi.fn(async () => {
        started.push("skills");
        return skillsGate.promise;
      }),
      listMachines: vi.fn(async () => {
        started.push("machines");
        return machinesGate.promise;
      }),
      readOwnerProfile: vi.fn(async () => {
        started.push("owner");
        return ownerGate.promise;
      }),
      readBotProfile: vi.fn(async () => {
        started.push("bot");
        return {
          name: "拾光",
          avatar_url: null,
          briefing_time: "07:30",
          evening_briefing_time: "22:00",
          timezone: "UTC",
        };
      }),
      readNotificationPreferences: vi.fn(async () => {
        started.push("notifications");
        return notificationsFixture;
      }),
    });

    const pending = new SettingsReadService(deps).getSettingsOverview();
    await flushMicrotasks();
    expect(started.sort()).toEqual([
      "bot",
      "feishu",
      "machines",
      "mcp",
      "model",
      "notifications",
      "owner",
      "search",
      "session",
      "setting:profile_cost_tier",
      "setting:profile_model_tier",
      "skills",
      "usage",
    ]);

    sessionGate.resolve(7);
    modelGate.resolve(modelConfigFixture);
    usageGate.resolve(usageFixture);
    searchGate.resolve(searchFixture);
    feishuGate.resolve(feishuFixture);
    mcpGate.resolve(mcpFixture);
    skillsGate.resolve(skillsFixture);
    machinesGate.resolve(machinesFixture);
    ownerGate.resolve({ display_name: "小明", font_scale: "normal", updated_at: NOW_ISO });

    const overview = await pending;
    expect(overview).toEqual({
      account: { auth_mode: "passcode", session_version: 7 },
      model: {
        config: modelConfigFixture,
        profile: { model_tier: "fast", cost_tier: "economy" },
        usage: usageFixture,
      },
      capabilities: {
        search: searchFixture,
        feishu: feishuFixture,
        mcp_servers: mcpFixture,
        skills: skillsFixture,
        machine: machinesFixture[1],
        machines: machinesFixture,
      },
      general: {
        owner_display_name: "小明",
        bot_name: "拾光",
        avatar_url: null,
        briefing_time: "07:30",
        evening_briefing_time: "22:00",
        timezone: "UTC",
        font_scale: "normal",
        notifications: notificationsFixture,
      },
    });
  });

  it("propagates exact downstream errors from general, capabilities, profile, and overview reads", async () => {
    const botErr = new Error("bot_profile 尚未初始化");
    await expect(
      new SettingsReadService(
        createDeps({
          readBotProfile: vi.fn(async () => {
            throw botErr;
          }),
        }),
      ).getGeneralSettings(),
    ).rejects.toBe(botErr);

    const modelErr = new Error("model decrypt failed");
    await expect(
      new SettingsReadService(
        createDeps({
          readModelConfig: vi.fn(async () => {
            throw modelErr;
          }),
        }),
      ).getSettingsOverview(),
    ).rejects.toBe(modelErr);

    const capErr = new Error("feishu config read failed");
    const capDeps = createDeps({
      readFeishuConfig: vi.fn(async () => {
        throw capErr;
      }),
    });
    await expect(new SettingsReadService(capDeps).getCapabilitiesConfig()).rejects.toBe(capErr);
    await expect(new SettingsReadService(capDeps).getSettingsOverview()).rejects.toBe(capErr);

    const tierErr = new Error("tier read failed");
    const tierDeps = createDeps({
      readSetting: vi.fn(async () => {
        throw tierErr;
      }),
    });
    await expect(new SettingsReadService(tierDeps).readProfileSettings()).rejects.toBe(tierErr);
    expect(tierDeps.readSetting).toHaveBeenCalledTimes(1);
  });
});
