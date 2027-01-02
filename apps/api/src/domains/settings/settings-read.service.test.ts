import type {
  CapabilitiesConfig,
  ModelConfig,
  NotificationPreferences,
  SettingsUsage,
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

const capabilitiesFixture = {
  search: { enabled: false, provider: "tavily", has_api_key: false, error: null },
  feishu: {
    enabled: false,
    has_app_id: false,
    has_app_secret: false,
    has_encrypt_key: false,
    has_verification_token: false,
    error: null,
  },
  mcp_servers: [],
  skills: [],
  machine: null,
  machines: [],
} as unknown as CapabilitiesConfig;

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
    readCapabilities: vi.fn(async () => capabilitiesFixture),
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

  it("short-circuits getGeneralSettings and getSettingsOverview when ensureReady rejects", async () => {
    const err = new Error("hub not ready");
    const deps = createDeps({
      ensureReady: vi.fn(async () => {
        throw err;
      }),
    });
    const service = new SettingsReadService(deps);

    await expect(service.getGeneralSettings()).rejects.toBe(err);
    await expect(service.getSettingsOverview()).rejects.toBe(err);

    expect(deps.readSetting).not.toHaveBeenCalled();
    expect(deps.readSessionVersion).not.toHaveBeenCalled();
    expect(deps.readOwnerProfile).not.toHaveBeenCalled();
    expect(deps.readBotProfile).not.toHaveBeenCalled();
    expect(deps.readNotificationPreferences).not.toHaveBeenCalled();
    expect(deps.readModelConfig).not.toHaveBeenCalled();
    expect(deps.readSettingsUsage).not.toHaveBeenCalled();
    expect(deps.readCapabilities).not.toHaveBeenCalled();
  });

  it("starts all overview reads concurrently after ensureReady and maps full 4-group payload", async () => {
    const started: string[] = [];
    const sessionGate = createDeferred<number>();
    const modelGate = createDeferred<ModelConfig>();
    const usageGate = createDeferred<SettingsUsage>();
    const capGate = createDeferred<CapabilitiesConfig>();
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
      readCapabilities: vi.fn(async () => {
        started.push("capabilities");
        return capGate.promise;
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
      "capabilities",
      "model",
      "notifications",
      "owner",
      "session",
      "setting:profile_cost_tier",
      "setting:profile_model_tier",
      "usage",
    ]);

    sessionGate.resolve(7);
    modelGate.resolve(modelConfigFixture);
    usageGate.resolve(usageFixture);
    capGate.resolve(capabilitiesFixture);
    ownerGate.resolve({ display_name: "小明", font_scale: "normal", updated_at: NOW_ISO });

    const overview = await pending;
    expect(overview).toEqual({
      account: { auth_mode: "passcode", session_version: 7 },
      model: {
        config: modelConfigFixture,
        profile: { model_tier: "fast", cost_tier: "economy" },
        usage: usageFixture,
      },
      capabilities: capabilitiesFixture,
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

  it("propagates exact downstream errors from general settings and overview reads", async () => {
    const botErr = new Error("bot_profile 尚未初始化");
    const generalDeps = createDeps({
      readBotProfile: vi.fn(async () => {
        throw botErr;
      }),
    });
    await expect(new SettingsReadService(generalDeps).getGeneralSettings()).rejects.toBe(botErr);

    const modelErr = new Error("model decrypt failed");
    const overviewDeps = createDeps({
      readModelConfig: vi.fn(async () => {
        throw modelErr;
      }),
    });
    await expect(new SettingsReadService(overviewDeps).getSettingsOverview()).rejects.toBe(
      modelErr,
    );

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
