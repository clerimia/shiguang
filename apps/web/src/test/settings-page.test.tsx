import type {
  Bootstrap,
  MachineNode,
  MachinePairing,
  MemoryFile,
  ModelConfig,
  ModelDiscoverResponse,
  SettingsOverview,
} from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { ShellActionsContext } from "../lib/shell-actions";
import { SettingsPage } from "../pages/SettingsPage";
import { resolveSettingsSection } from "../pages/settings/sections";

const now = "2026-12-23T06:00:00.000Z";
const futureExpiry = "2099-01-01T00:00:00.000Z";

const bootstrapFixture: Bootstrap = {
  owner: { display_name: "小明", font_scale: "normal", updated_at: now },
  bot: {
    name: "拾光",
    avatar_url: null,
    focus_areas: [],
    quiet_mode: true,
    briefing_time: "07:30",
    evening_briefing_time: "21:00",
    timezone: "Asia/Shanghai",
    created_at: now,
    updated_at: now,
  },
  needs_onboarding: false,
  server_time: now,
};

const machineFixture: MachineNode = {
  id: "node_1",
  name: "amiri",
  enabled: true,
  is_default: true,
  role: "primary",
  trust_mode: "autonomous",
  status: "online",
  has_token: true,
  masked_token: "sg_***1234",
  workspace_root: "/opt/shiguang-machine/workspace",
  hostname: "amiri",
  platform: "linux",
  node_version: "22.23.5",
  uptime_sec: 1200,
  disk_free_mb: 24576,
  last_heartbeat_at: now,
  created_at: now,
  updated_at: now,
};

const overviewFixture: SettingsOverview = {
  account: { auth_mode: "passcode", session_version: 1 },
  model: {
    config: {
      configured: true,
      source: "env",
      masked_key: null,
      provider: "mock",
      base_url: "",
      model: "mock",
      daily_token_budget: null,
      thinking_level: null,
      tier_models: { fast: "", balanced: "", deep: "" },
    },
    profile: { model_tier: null, cost_tier: null },
    usage: {
      today: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        calls: 0,
        unclassified_tokens: 0,
      },
      last_7_days: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        calls: 0,
        unclassified_tokens: 0,
      },
      last_30_days: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        calls: 0,
        unclassified_tokens: 0,
      },
      daily: [],
      daily_token_budget: null,
      budget_exhausted: false,
      circuit_open: false,
    },
  },
  capabilities: {
    search: { configured: false, source: "none", masked_key: null, enabled: false },
    feishu: {
      configured: false,
      source: "none",
      enabled: false,
      app_id: "",
      masked_app_secret: null,
      masked_verification_token: null,
      masked_encrypt_key: null,
      allowed_open_id: "",
      webhook_path: "/api/channels/feishu/webhook",
    },
    mcp_servers: [],
    skills: [],
    machine: machineFixture,
    machines: [machineFixture],
  },
  general: {
    owner_display_name: "小明",
    bot_name: "拾光",
    avatar_url: null,
    focus_areas: [],
    quiet_mode: true,
    briefing_time: "07:30",
    evening_briefing_time: "21:00",
    timezone: "Asia/Shanghai",
    font_scale: "normal",
    notifications: {
      enabled: false,
      categories: { approval: true, briefing: true, proactive: true },
    },
  },
};

const soulFixture: MemoryFile = {
  path: "SOUL.md",
  folder: "",
  title: "SOUL",
  content_md: "保持克制安静。",
  version: 2,
  updated_by: "owner",
  updated_at: now,
  source: null,
  references: [],
  revisions: [],
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const setInputValue = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("Single-user 5-group SettingsPage", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  const renderSettings = async (initialEntry: string) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <ShellActionsContext.Provider
              value={{
                openSettings: vi.fn(),
                openProfile: vi.fn(),
                openRightPanel: vi.fn(),
                panelCollapsed: false,
                setPanelCollapsed: vi.fn(),
                isDesktop: true,
              }}
            >
              <ToastProvider>
                <SettingsPage />
              </ToastProvider>
            </ShellActionsContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  };

  beforeEach(() => {
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("maps legacy section query params cleanly to the 5-group layout", () => {
    expect(resolveSettingsSection("usage")).toBe("model");
    expect(resolveSettingsSection("inspector")).toBe("other");
    expect(resolveSettingsSection("shortcuts")).toBe("other");
    expect(resolveSettingsSection("soul")).toBe("general");
    expect(resolveSettingsSection("instructions")).toBe("general");
    expect(resolveSettingsSection("connectors")).toBe("capabilities");
    expect(resolveSettingsSection("machine")).toBe("capabilities");
    expect(resolveSettingsSection("mcp")).toBe("capabilities");
    expect(resolveSettingsSection("skills")).toBe("capabilities");
    expect(resolveSettingsSection("feishu")).toBe("capabilities");
    expect(resolveSettingsSection("briefing")).toBe("briefing");
  });

  it("shows 5 groups and 4 orthogonal capability tabs without SOUL or instructions inside capabilities", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url === "/api/bootstrap") return jsonResponse(bootstrapFixture);
        if (url === "/api/settings/overview") return jsonResponse(overviewFixture);
        return jsonResponse({}, 404);
      }),
    );

    await renderSettings("/settings?section=capabilities");

    await vi.waitFor(() => expect(container.textContent).toContain("amiri"));
    expect(container.textContent).toContain("账号");
    expect(container.textContent).toContain("模型");
    expect(container.textContent).toContain("能力");
    expect(container.textContent).toContain("通用");
    expect(container.textContent).toContain("其它");
    expect(container.textContent).toContain("Home");
    expect(container.textContent).toContain("自动执行");
    expect(container.textContent).toContain("在线");
    expect(container.textContent).not.toContain("MCP 服务");
    expect(container.textContent).not.toContain("飞书个人私聊");
    expect(container.textContent).not.toContain("SOUL.md");
    expect(container.textContent).not.toContain("行为准则");

    const clickTab = async (label: string) => {
      const tab = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(
        (el) => el.textContent?.trim() === label,
      )!;
      expect(tab).toBeTruthy();
      await act(async () => tab.click());
    };

    await clickTab("应用与工具");
    await vi.waitFor(() => expect(container.textContent).toContain("MCP 服务"));
    expect(container.textContent).toContain("网页搜索");
    expect(container.textContent).not.toContain("添加设备");

    await clickTab("技能");
    await vi.waitFor(() => expect(container.textContent).toContain("暂无技能"));
    expect(container.textContent).not.toContain("MCP 服务");

    await clickTab("聊天工具");
    await vi.waitFor(() => expect(container.textContent).toContain("飞书个人私聊"));
    expect(container.textContent).not.toContain("网页搜索");
    expect(container.textContent).not.toContain("SOUL.md");
    expect(container.textContent).not.toContain("行为准则");
  });

  it("renders SOUL.md in General, saves updates, and renders Service Status / Shortcuts / About in Other", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, body });
        if (url === "/api/bootstrap") return jsonResponse(bootstrapFixture);
        if (url === "/api/settings/general" && method === "PUT") {
          return jsonResponse({
            ...overviewFixture.general,
            ...(body as Partial<SettingsOverview["general"]>),
          });
        }
        if (url === "/api/settings/soul" && method === "GET") return jsonResponse(soulFixture);
        if (url === "/api/settings/soul" && method === "PUT") {
          return jsonResponse({
            file: {
              ...soulFixture,
              content_md: (body as { content_md: string }).content_md,
              version: 3,
            },
          });
        }
        if (url === "/api/settings/usage") return jsonResponse(overviewFixture.model.usage);
        return jsonResponse({}, 404);
      }),
    );

    await renderSettings("/settings?section=general");

    await vi.waitFor(() => expect(container.textContent).toContain("SOUL.md"));
    expect(container.textContent).toContain("外观");
    expect(container.textContent).not.toContain("快捷键");
    expect(container.textContent).not.toContain("行为准则");

    const displayInput = container.querySelector<HTMLInputElement>('input[aria-label="我的称呼"]')!;
    const botNameInput = container.querySelector<HTMLInputElement>('input[aria-label="助手名称"]')!;
    await setInputValue(displayInput, "阿明");
    await setInputValue(botNameInput, "小光");
    const saveProfileBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "保存",
    )!;
    await act(async () => saveProfileBtn.click());
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url === "/api/settings/general" && c.method === "PUT")).toBe(true),
    );
    expect(
      calls.find((c) => c.url === "/api/settings/general" && c.method === "PUT")?.body,
    ).toEqual({
      owner_display_name: "阿明",
      bot_name: "小光",
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="SOUL.md"]',
    )!;
    await setInputValue(textarea, "更简洁、直接。");
    const saveBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="保存 SOUL.md"]',
    )!;
    await act(async () => saveBtn.click());

    await vi.waitFor(() =>
      expect(calls.some((c) => c.url === "/api/settings/soul" && c.method === "PUT")).toBe(true),
    );
    expect(calls.find((c) => c.url === "/api/settings/soul" && c.method === "PUT")?.body).toEqual({
      content_md: "更简洁、直接。",
      expected_version: 2,
    });

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderSettings("/settings?section=other");

    await vi.waitFor(() => expect(container.textContent).toContain("探测恢复"));
    expect(container.textContent).toContain("服务状态");
    expect(container.textContent).toContain("快捷键");
    expect(container.textContent).toContain("关于");
    expect(container.textContent).toContain("单人自部署");
  });

  it("replaces tier/cost selectors with dynamic thinking_level and default-collapsed advanced routing", async () => {
    const modelConfigFixture: ModelConfig = {
      configured: true,
      source: "ui",
      masked_key: "sk-***1234",
      provider: "anthropic",
      base_url: "https://api.anthropic.com",
      model: "claude-sonnet-4-6",
      daily_token_budget: null,
      thinking_level: "high",
      tier_models: { fast: "", balanced: "", deep: "" },
      active_capabilities: {
        reasoning: true,
        vision: true,
        context_window: 200_000,
        max_tokens: 16_384,
        thinking_levels: ["low", "medium", "high"],
        cost_input_per_m: 3,
        cost_output_per_m: 15,
      },
    };
    const discoverFixture: ModelDiscoverResponse = {
      ok: true,
      source: "endpoint",
      models: [
        {
          id: "claude-haiku-4-5",
          name: "Claude Haiku 4.5",
          provider: "anthropic",
          catalog_match: true,
          recommended_tier: "fast",
          capabilities: {
            reasoning: false,
            vision: true,
            context_window: 200_000,
            max_tokens: 8_192,
            thinking_levels: ["off"],
            cost_input_per_m: 1,
            cost_output_per_m: 5,
          },
        },
        {
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          provider: "anthropic",
          catalog_match: true,
          recommended_tier: "balanced",
          capabilities: modelConfigFixture.active_capabilities ?? null,
        },
      ],
    };

    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, body });
        if (url === "/api/bootstrap") return jsonResponse(bootstrapFixture);
        if (url === "/api/settings/model" && method === "GET") {
          return jsonResponse(modelConfigFixture);
        }
        if (url === "/api/settings/model" && method === "PUT") {
          return jsonResponse({
            ...modelConfigFixture,
            ...(body as Partial<ModelConfig>),
          });
        }
        if (url === "/api/settings/model/discover" && method === "POST") {
          return jsonResponse(discoverFixture);
        }
        if (url === "/api/settings/usage") {
          return jsonResponse(overviewFixture.model.usage);
        }
        return jsonResponse({}, 404);
      }),
    );

    await renderSettings("/settings?section=model");

    await vi.waitFor(() => expect(container.textContent).toContain("思考强度"));
    expect(container.textContent).toContain("端点与密钥");
    expect(container.textContent).not.toContain("模型档");
    expect(container.textContent).not.toContain("成本档");
    expect(container.textContent).not.toContain("服务状态");
    expect(container.textContent).toContain("高级路由");
    // Advanced routing starts collapsed
    expect(container.querySelector('input[aria-label="日常对话模型"]')).toBeNull();
    expect(container.querySelector('button[aria-label="保存高级路由"]')).toBeNull();

    // Dynamic thinking options from catalog capabilities
    const thinkingGroup = container.querySelector('[aria-label="思考强度"]')!;
    expect(thinkingGroup.textContent).toContain("低");
    expect(thinkingGroup.textContent).toContain("中");
    expect(thinkingGroup.textContent).toContain("高");
    expect(thinkingGroup.textContent).not.toContain("极高");

    // Discover models and switch to non-reasoning model
    const discoverBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="拉取模型"]',
    )!;
    await act(async () => discoverBtn.click());
    await vi.waitFor(() => expect(container.textContent).toContain("2 个模型"));

    const modelInput = container.querySelector<HTMLInputElement>('input[aria-label="模型名"]')!;
    await setInputValue(modelInput, "claude-haiku-4-5");
    await vi.waitFor(() => expect(container.textContent).toContain("当前模型不支持"));

    // Custom unknown model falls back to off/low/medium/high
    await setInputValue(modelInput, "custom-reasoning-v1");
    await vi.waitFor(() => {
      const group = container.querySelector('[aria-label="思考强度"]');
      expect(group?.textContent).toContain("关");
      expect(group?.textContent).toContain("高");
    });

    // Expand advanced routing and verify save button appears only when dirty
    const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("高级路由"),
    )!;
    await act(async () => trigger.click());
    await vi.waitFor(() =>
      expect(container.querySelector('input[aria-label="日常对话模型"]')).toBeTruthy(),
    );
    expect(container.querySelector('button[aria-label="保存高级路由"]')).toBeNull();

    const fastInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="日常对话模型"]',
    )!;
    await setInputValue(fastInput, "claude-haiku-4-5");
    const saveRoutingBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="保存高级路由"]',
    )!;
    expect(saveRoutingBtn).toBeTruthy();
    await act(async () => saveRoutingBtn.click());

    await vi.waitFor(() =>
      expect(calls.some((c) => c.url === "/api/settings/model" && c.method === "PUT")).toBe(true),
    );
    expect(calls.find((c) => c.url === "/api/settings/model" && c.method === "PUT")?.body).toEqual({
      tier_models: { fast: "claude-haiku-4-5", balanced: "", deep: "" },
    });
  });

  it("supports 2-step Device Onboarding, validates SSH target client-side, never sends SSH target, and flips to 已上线", async () => {
    const newNodeOffline: MachineNode = {
      ...machineFixture,
      id: "node_new",
      name: "mini-pc",
      role: "companion",
      trust_mode: "confirm_high_risk",
      status: "offline",
      is_default: false,
      hostname: null,
      platform: null,
    };
    const pairingFixture: MachinePairing = {
      node: newNodeOffline,
      pairing_code: "PAIR_SECRET_999",
      expires_at: futureExpiry,
      ws_path: "/ws/machine",
      install_sh_path: "/api/machine/install.sh",
      install_ps1_path: "/api/machine/install.ps1",
    };

    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    let currentOverview: SettingsOverview = overviewFixture;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, body });
        if (url === "/api/bootstrap") return jsonResponse(bootstrapFixture);
        if (url === "/api/settings/overview") return jsonResponse(currentOverview);
        if (url === "/api/settings/capabilities/machines" && method === "POST") {
          currentOverview = {
            ...currentOverview,
            capabilities: {
              ...currentOverview.capabilities,
              machines: [machineFixture, newNodeOffline],
            },
          };
          return jsonResponse(pairingFixture, 201);
        }
        return jsonResponse({}, 404);
      }),
    );

    await renderSettings("/settings?section=capabilities");
    await vi.waitFor(() => expect(container.textContent).toContain("添加设备"));

    const addBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("添加设备"),
    )!;
    await act(async () => addBtn.click());

    await vi.waitFor(() =>
      expect(document.body.querySelector('input[aria-label="设备名称"]')).toBeTruthy(),
    );

    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="设备名称"]',
    )!;
    const sshInput = document.body.querySelector<HTMLInputElement>('input[aria-label="SSH 目标"]')!;
    await setInputValue(nameInput, "mini-pc");
    await setInputValue(sshInput, "root@host; rm -rf /");

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("格式应为 user@host 或 host"),
    );
    const nextBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "下一步",
    )!;
    expect(nextBtn.disabled).toBe(true);

    await setInputValue(sshInput, "root@1.2.3.4");
    await vi.waitFor(() => expect(nextBtn.disabled).toBe(false));
    await act(async () => nextBtn.click());

    await vi.waitFor(() =>
      expect(
        calls.some((c) => c.url === "/api/settings/capabilities/machines" && c.method === "POST"),
      ).toBe(true),
    );
    const postCall = calls.find(
      (c) => c.url === "/api/settings/capabilities/machines" && c.method === "POST",
    )!;
    // SSH target must never be sent to the backend.
    expect(postCall.body).toEqual({
      name: "mini-pc",
      role: "companion",
      trust_mode: "confirm_high_risk",
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("等待连接"));
    expect(document.body.textContent).toContain("curl -fsSL");
    expect(document.body.textContent).toContain("PAIR_SECRET_999");
    expect(document.body.textContent).toContain("ssh -- 'root@1.2.3.4'");

    // Simulate WebSocket machine.status_update invalidating overview with online status
    currentOverview = {
      ...currentOverview,
      capabilities: {
        ...currentOverview.capabilities,
        machines: [
          machineFixture,
          { ...newNodeOffline, status: "online", hostname: "mini-pc", platform: "linux" },
        ],
      },
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["settings", "overview"] });
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("已上线"));
  });
});
