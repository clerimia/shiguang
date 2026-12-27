import type {
  Bootstrap,
  MachineNode,
  MachineInstallation,
  MachineInstallationStatus,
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
    avatar: { kind: "preset", id: "sky-1" },
    avatar_url: null,
    briefing_time: "07:30",
    evening_briefing_time: "21:00",
    timezone: "Asia/Shanghai",
    created_at: now,
    updated_at: now,
  },
  onboarding_status: "completed",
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
      availability: "ready",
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
    avatar: { kind: "preset", id: "sky-1" },
    avatar_url: null,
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
    expect(container.textContent).toContain("专属电脑");
    expect(container.textContent).not.toContain("添加专属电脑");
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
    expect(container.textContent).not.toContain("添加服务器");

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
        if (url === "/api/settings/model") {
          return jsonResponse({
            ...overviewFixture.model.config,
            provider: "anthropic",
            availability: "unconfigured",
            reason: "not_configured",
            configured: false,
            source: "none",
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    await renderSettings("/settings?section=general");

    await vi.waitFor(() => expect(container.textContent).toContain("SOUL.md"));
    expect(container.textContent).toContain("外观");
    expect(container.textContent).toContain("助手头像");
    expect(container.textContent).toContain("重新进入初见");
    expect(container.textContent).not.toContain("默认保持安静");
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

    await vi.waitFor(() => expect(container.textContent).toContain("去配置"));
    expect(container.textContent).toContain("未配置");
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
      availability: "ready",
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
    expect(container.textContent).toContain("已就绪");
    expect(container.querySelector('[aria-label="提供商"]')?.textContent).not.toContain("Mock");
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

  it("displays model blocked reason, retry_after, hides mock, and preserves unsaved draft on failure", async () => {
    const blockedConfig: ModelConfig = {
      configured: true,
      source: "ui",
      masked_key: "sk-***1234",
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      model: "gpt-4o",
      daily_token_budget: null,
      thinking_level: null,
      availability: "blocked",
      reason: "rate_limited",
      retry_after: 45,
      tier_models: { fast: "", balanced: "", deep: "" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/bootstrap") return jsonResponse(bootstrapFixture);
        if (url === "/api/settings/model" && method === "GET") return jsonResponse(blockedConfig);
        if (url === "/api/settings/model" && method === "PUT") {
          return jsonResponse({ error: { code: "BAD_REQUEST", message: "保存失败" } }, 500);
        }
        if (url === "/api/settings/usage") return jsonResponse(overviewFixture.model.usage);
        return jsonResponse({}, 404);
      }),
    );

    await renderSettings("/settings?section=model");

    await vi.waitFor(() => expect(container.textContent).toContain("触发限流"));
    expect(container.textContent).toContain("45s 后再试");
    expect(container.querySelector('[aria-label="提供商"]')?.textContent).not.toContain("Mock");

    const modelInput = container.querySelector<HTMLInputElement>('input[aria-label="模型名"]')!;
    await setInputValue(modelInput, "gpt-4.1");
    const saveBtn = container.querySelector<HTMLButtonElement>('button[aria-label="保存模型"]')!;
    await act(async () => saveBtn.click());
    await vi.waitFor(() => expect(modelInput.value).toBe("gpt-4.1"));
  });

  it("saves chosen preset avatar from GeneralSettings", async () => {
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
        if (url === "/api/settings/soul") return jsonResponse(soulFixture);
        if (url === "/api/settings/moment-capture") {
          return jsonResponse({
            enabled: false,
            token_preview: null,
            updated_at: null,
            endpoint_path: "/api/moments/capture",
          });
        }
        if (url === "/api/push/config") {
          return jsonResponse({
            vapid_configured: false,
            vapid_public_key: null,
            preferences: overviewFixture.general.notifications,
            subscription_count: 0,
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    await renderSettings("/settings?section=general");
    await vi.waitFor(() => expect(container.textContent).toContain("助手头像"));
    const groupBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "换一组",
    )!;
    await act(async () => groupBtn.click());
    const foxBtn = container.querySelector<HTMLButtonElement>('button[aria-label="小狐"]')!;
    await act(async () => foxBtn.click());
    const saveProfileBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "保存",
    )!;
    await act(async () => saveProfileBtn.click());

    await vi.waitFor(() =>
      expect(calls.some((c) => c.url === "/api/settings/general" && c.method === "PUT")).toBe(true),
    );
    expect(
      calls.find((c) => c.url === "/api/settings/general" && c.method === "PUT")?.body,
    ).toEqual({ avatar: { kind: "preset", id: "warm-1" } });
  });

  describe("device onboarding", () => {
    const machines = "/api/settings/capabilities/machines";
    const server: MachineNode = {
      ...machineFixture,
      id: "srv",
      name: "hk-web",
      capabilities: ["stat"],
      is_default: false,
      role: "server",
      trust_mode: "confirm_high_risk",
    };
    const companion: MachineNode = { ...server, id: "laptop", name: "laptop", role: "companion" };
    const ticket: MachineInstallation = {
      id: "try1",
      role: "server",
      stage: "waiting",
      node_id: null,
      error: null,
      expires_at: futureExpiry,
      pairing_code: "PAIR_SECRET_999",
      install_sh_path: "/api/machine/install-linux.sh",
    };
    const advance = async (ms = 25) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    const click = async (label: string) => {
      const scope = document.querySelector('[role="alertdialog"]') ?? document.body;
      const button = [...scope.querySelectorAll<HTMLElement>('button,[role="radio"]')].find(
        (el) => el.getAttribute("aria-label") === label || el.textContent?.trim() === label,
      );
      expect(button, label).toBeTruthy();
      await act(async () => button!.click());
      await advance();
    };
    async function openDevices(nodes: MachineNode[], installation = ticket) {
      const calls: Array<{ url: string; method: string; body: unknown }> = [];
      const state = {
        installation,
        status: {
          id: installation.id,
          role: installation.role,
          stage: installation.stage,
          node_id: null,
          error: null,
          expires_at: installation.expires_at,
        } as MachineInstallationStatus,
        pass: false,
        pollError: false,
        pollDelay: 0,
      };
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const url = String(input);
          const method = init?.method ?? "GET";
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          calls.push({ url, method, body });
          if (url === "/api/bootstrap") return jsonResponse(bootstrapFixture);
          if (url === "/api/settings/overview")
            return jsonResponse({
              ...overviewFixture,
              capabilities: {
                ...overviewFixture.capabilities,
                machine: nodes.find((node) => node.role === "primary") ?? null,
                machines: nodes,
              },
            });
          if (url === `${machines}/installations` && method === "POST")
            return jsonResponse(state.installation, 201);
          if (url === `${machines}/installations/${state.installation.id}` && method === "GET") {
            const response = state.pollError ? jsonResponse({}, 503) : jsonResponse(state.status);
            if (state.pollDelay)
              await new Promise((resolve) => setTimeout(resolve, state.pollDelay));
            return response;
          }
          if (url === "/api/settings/capabilities/test")
            return jsonResponse({ ok: state.pass, latency_ms: 3 });
          if (url === `${machines}/srv/maintenance` && method === "POST") {
            const node = nodes.find((item) => item.id === "srv");
            if (node && ["enable_updates", "disable_updates"].includes(body.action)) {
              node.auto_update = body.action === "enable_updates";
            }
            return jsonResponse({ accepted: true }, 202);
          }
          if (url === `${machines}/srv/browser` && method === "POST")
            return jsonResponse({
              text: body.action === "snapshot" ? "heading [ref=abc] <script>" : "ok",
            });
          if (url === `${machines}/srv/pairing`)
            return jsonResponse({
              node: nodes.find((node) => node.id === "srv"),
              pairing_code: "REPAIR",
              install_ps1_path: "/api/machine/install.ps1",
              install_sh_path: state.installation.install_sh_path,
              expires_at: state.installation.expires_at,
            });
          if (url === `${machines}/srv` && method === "PATCH")
            return jsonResponse({ ...server, ...body });
          if (url === `${machines}/srv` && method === "DELETE") return jsonResponse({ ok: true });
          return jsonResponse({}, 404);
        }),
      );
      await renderSettings("/settings?section=capabilities");
      await vi.waitFor(() => expect(container.textContent).toContain("添加服务器"));
      vi.useFakeTimers();
      return {
        state,
        calls,
        polls: () => calls.filter((c) => c.url.includes("/installations/")),
        tests: () => calls.filter((c) => c.url.endsWith("/test")),
      };
    }
    afterEach(() => {
      vi.useRealTimers();
    });

    it("creates by purpose, keeps SSH local and verifies the paired target before reporting success", async () => {
      const { state, calls, polls, tests } = await openDevices([machineFixture]);
      expect(container.textContent).not.toContain("我的设备");
      await click("添加服务器");
      expect(calls.filter((call) => call.method === "POST")).toEqual([
        { url: `${machines}/installations`, method: "POST", body: { role: "server" } },
      ]);
      expect(document.body.querySelector('input:not([aria-hidden="true"])')).toBeNull();
      expect(document.body.textContent).toContain("--user dedicated");
      expect(document.body.textContent).not.toContain("--replace");
      await click("本机 SSH 命令");
      const ssh = document.body.querySelector<HTMLInputElement>('input[aria-label="SSH 目标"]')!;
      await setInputValue(ssh, "user@host;id");
      expect(ssh.getAttribute("aria-invalid")).toBe("true");
      await setInputValue(ssh, "ops@host:222");
      expect(document.body.textContent).toContain("ssh -p 222 -- 'ops@host'");
      expect(document.body.querySelector('input[type="password"]')).toBeNull();
      state.status.stage = "verifying";
      await advance(2100);
      expect(document.body.textContent).toContain("校验签名");
      expect(document.body.textContent).not.toContain(ticket.pairing_code);
      state.status = { ...state.status, stage: "paired", node_id: server.id };
      await advance(2100);
      expect(document.body.textContent).toContain("已配对");
      expect(tests()).toHaveLength(0);
      state.status.stage = "online";
      await advance(2100);
      await advance();
      expect(tests().map((call) => call.body)).toEqual([{ capability: "machine", node_id: "srv" }]);
      expect(document.body.textContent).not.toContain("已上线");
      const count = polls().length;
      state.pass = true;
      await click("重新测试");
      await advance(5000);
      expect(polls()).toHaveLength(count);
      expect(tests()).toHaveLength(2);
      expect(document.body.textContent).toContain("已上线");
      expect(JSON.stringify(calls)).not.toMatch(/ops@host|PAIR_SECRET/);
    });

    it("requires explicit root confirmation and stops polling on close", async () => {
      const { calls, polls } = await openDevices([], { ...ticket, role: "primary" });
      await click("添加专属电脑");
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({ role: "primary" });
      await click("高级选项");
      expect(document.body.textContent).not.toMatch(/--browser|--desktop/);
      await click("浏览器 · 需 Chromium");
      await click("远程桌面 · 需 Xvfb");
      await click("当前账号");
      expect(document.body.textContent).toContain("--user current --browser --desktop");
      await click("root");
      expect(document.body.textContent).not.toContain("--confirm-root");
      await click("确认使用 root");
      expect(document.body.textContent).toContain("--user root --confirm-root");
      expect(document.body.textContent).not.toMatch(/--browser|--desktop|Chromium|Xvfb/);
      await click("独立账号");
      expect(document.body.textContent).not.toMatch(/--browser|--desktop/);
      await click("关闭");
      const count = polls().length;
      await advance(5100);
      expect(polls()).toHaveLength(count);
      expect(document.body.textContent).not.toContain(ticket.pairing_code);
    });

    it("keeps the SSH draft and advanced options across a failed status poll and retry", async () => {
      const { calls, state } = await openDevices([]);
      await click("添加服务器");
      await click("本机 SSH 命令");
      const target = () => document.querySelector<HTMLInputElement>('[aria-label="SSH 目标"]');
      await setInputValue(target()!, "ops@host:222");
      await click("高级选项");
      await click("当前账号");
      await click("浏览器 · 需 Chromium");
      await click("远程桌面 · 需 Xvfb");
      state.pollError = true;
      await advance(2100);
      expect(document.body.textContent).toContain("无法获取安装状态");
      state.pollError = false;
      await click("重试");
      expect(document.body.textContent).not.toContain("无法获取安装状态");
      expect(target()?.value).toBe("ops@host:222");
      expect(document.body.textContent).toContain("--user current --browser --desktop");
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
      expect(JSON.stringify(calls)).not.toMatch(/ops@host|PAIR_SECRET/);
    });

    it("shows Node requirements, retries polling in place and replaces failed or expired commands", async () => {
      const { calls, polls, state } = await openDevices([], {
        ...ticket,
        install_sh_path: "/api/machine/install.sh",
      });
      state.pollError = true;
      await click("添加服务器");
      await advance();
      expect(document.body.textContent).toContain("无法获取安装状态");
      state.pollError = false;
      await click("重试");
      expect(document.body.textContent).toContain("需 Node.js ≥ 22 · 非 root 账号");
      expect(document.body.textContent).toContain("/api/machine/install.sh");
      expect(document.body.textContent).not.toMatch(/--user|高级选项/);
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
      state.status = { ...state.status, stage: "failed", error: "安装包签名校验失败" };
      await advance(2100);
      expect(document.body.textContent).toContain("安装包签名校验失败");
      const count = polls().length;
      await advance(5100);
      expect(polls()).toHaveLength(count);
      state.installation = {
        ...ticket,
        id: "try2",
        pairing_code: "NEW_CODE",
        expires_at: new Date(Date.now() + 1500).toISOString(),
      };
      state.status = {
        ...state.status,
        id: "try2",
        stage: "waiting",
        expires_at: state.installation.expires_at,
      };
      await click("重新获取命令");
      expect(document.body.textContent).toContain("NEW_CODE");
      await advance(2300);
      await advance();
      expect(document.body.textContent).toContain("配对码已过期");
      expect(document.body.textContent).not.toContain("NEW_CODE");
    });

    it.each(["paired", "online"] as const)(
      "checks once at expiry and accepts a last-second %s result despite a slow previous poll",
      async (stage) => {
        const { state, polls, tests } = await openDevices([]);
        vi.setSystemTime(Date.parse(futureExpiry) - 3000);
        await click("添加服务器");
        state.pollDelay = 4000;
        await advance(1000);
        await advance(1100);
        expect(polls()).toHaveLength(2);
        state.status = { ...state.status, stage, node_id: server.id };
        state.pass = true;
        state.pollDelay = 1500;
        await advance(1000);
        expect(polls()).toHaveLength(3);
        const copy = document.querySelector<HTMLButtonElement>('[aria-label="复制安装命令"]');
        expect(copy?.disabled).toBe(true);
        expect(document.body.textContent).not.toContain(ticket.pairing_code);
        expect(document.body.textContent).not.toContain("配对码已过期");
        await advance(1600);
        await advance();
        expect(polls()).toHaveLength(3);
        if (stage === "paired") {
          expect(document.body.textContent).toContain("已配对，等待设备上线");
          expect(tests()).toHaveLength(0);
          state.status.stage = "online";
          state.pollDelay = 0;
        }
        await advance(3000);
        await advance();
        expect(polls()).toHaveLength(stage === "paired" ? 4 : 3);
        expect(tests().map((call) => call.body)).toEqual([
          { capability: "machine", node_id: "srv" },
        ]);
        expect(document.body.textContent).toContain("已上线");
      },
    );

    it("makes one final check when expiry coincides with a poll and keeps the failure reason", async () => {
      const { state, polls } = await openDevices([]);
      vi.setSystemTime(Date.parse(futureExpiry) - 2000);
      state.status.stage = "verifying";
      await click("添加服务器");
      state.status = { ...state.status, stage: "failed", error: "安装包签名校验失败" };
      await advance(2000);
      await advance();
      expect(document.body.textContent).toContain("安装包签名校验失败");
      await advance(4000);
      expect(polls()).toHaveLength(2);
    });

    it("retries a failed final check on the same session and stops on confirmed expiry", async () => {
      const { calls, state, polls } = await openDevices([]);
      vi.setSystemTime(Date.parse(futureExpiry) - 1000);
      await click("添加服务器");
      state.pollError = true;
      await advance(1000);
      await advance();
      expect(document.body.textContent).toContain("无法获取安装状态");
      expect(document.body.textContent).not.toContain("配对码已过期");
      await advance(4000);
      expect(polls()).toHaveLength(2);
      state.pollError = false;
      state.status.stage = "expired";
      await click("重试");
      expect(document.body.textContent).toContain("配对码已过期");
      await advance(4000);
      expect(polls()).toHaveLength(3);
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });

    it("resumes the same paired session after a startup timeout, even after code expiry", async () => {
      const { state, calls, polls } = await openDevices([], {
        ...ticket,
        expires_at: new Date(Date.now() + 5000).toISOString(),
      });
      state.status = { ...state.status, stage: "paired", node_id: server.id };
      await click("添加服务器");
      await advance();
      await advance(61_000);
      expect(document.body.textContent).toContain("请检查主机上的服务");
      const count = polls().length;
      await advance(5000);
      expect(polls()).toHaveLength(count);
      state.pass = true;
      state.status.stage = "online";
      await click("重试");
      await advance();
      await advance();
      expect(document.body.textContent).toContain("已上线");
      expect(calls.filter((c) => c.url === `${machines}/installations`)).toHaveLength(1);
    });

    it.each([
      ["禁用", "PATCH", { enabled: false }],
      ["解绑", "DELETE", undefined],
    ] as const)("confirms %s on the selected server only", async (label, method, body) => {
      const { calls, tests } = await openDevices([machineFixture, server]);
      await click("管理 hk-web");
      await click("测试连接");
      expect(tests()[0]?.body).toEqual({ capability: "machine", node_id: "srv" });
      await click("高级选项");
      await click(label);
      expect(calls.some((call) => call.method === method)).toBe(false);
      await click(label);
      expect(calls.find((call) => call.method === method)).toEqual({
        url: `${machines}/srv`,
        method,
        body,
      });
    });

    it.each([
      { status: "offline" },
      { status: "connecting" },
      { status: "error" },
      { enabled: false },
      { capabilities: [] },
    ] satisfies Partial<MachineNode>[])("hides unavailable actions for %o", async (override) => {
      const node: MachineNode = {
        ...server,
        capabilities: ["maintenance", "browser", "browser.view", "desktop.open", "view.release"],
        ...override,
      };
      await openDevices([node]);
      await click("管理 hk-web");
      await click("高级选项");
      expect(document.body.textContent).not.toMatch(
        /浏览器|远程桌面|交还控制权|自动更新|立即更新|卸载|未安装|测试连接/,
      );
    });

    it("supports browser actions without a view and scopes the snapshot to its space", async () => {
      const { calls } = await openDevices([{ ...server, capabilities: ["browser"] }]);
      await click("管理 hk-web");
      expect(document.body.textContent).not.toMatch(/浏览器画面|远程桌面|接管|交还控制权/);
      await click("浏览器操作");
      await click("开启浏览器");
      const input = document.querySelector<HTMLInputElement>('input[aria-label="网页地址"]')!;
      await setInputValue(input, "javascript:alert(1)");
      await click("导航");
      await setInputValue(input, "https://example.org/");
      await click("导航");
      await click("查看快照");
      expect(document.body.querySelector("pre")?.textContent).toBe("heading [ref=abc] <script>");
      await click("临时");
      expect(document.body.textContent).not.toContain("ref=abc");
      await click("浏览器操作");
      await click("查看快照");
      expect(calls.filter((c) => c.url === `${machines}/srv/browser`).map((c) => c.body)).toEqual([
        { action: "open", spaceId: 1 },
        { action: "navigate", spaceId: 1, url: "https://example.org/" },
        { action: "snapshot", spaceId: 1 },
        { action: "snapshot", spaceId: 2 },
      ]);
    });

    it("keeps the selected space, address, snapshot and expanded sections when unbinding is canceled", async () => {
      const { calls } = await openDevices([{ ...server, capabilities: ["browser"] }]);
      await click("管理 hk-web");
      await click("临时");
      await click("浏览器操作");
      const address = () => document.querySelector<HTMLInputElement>('[aria-label="网页地址"]');
      await setInputValue(address()!, "https://example.org/draft");
      await click("查看快照");
      await click("高级选项");
      await click("解绑");
      await click("取消");
      expect(calls.some((call) => call.method === "DELETE")).toBe(false);
      expect(address()?.value).toBe("https://example.org/draft");
      expect(document.querySelector("pre")?.textContent).toContain("ref=abc");
      for (const label of ["浏览器操作", "高级选项"]) {
        const trigger = [...document.querySelectorAll("button")].find(
          (button) => button.textContent?.trim() === label,
        );
        expect(trigger?.getAttribute("aria-expanded")).toBe("true");
      }
      await click("导航");
      expect(calls.at(-1)?.body).toEqual({
        action: "navigate",
        spaceId: 2,
        url: "https://example.org/draft",
      });
      await click("解绑");
      await click("解绑");
      expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual([
        `${machines}/srv`,
      ]);
    });

    it("refreshes reported updates and requires a separate, device-specific uninstall confirmation", async () => {
      const { calls } = await openDevices([
        machineFixture,
        { ...server, capabilities: ["maintenance"], auto_update: false },
      ]);
      const requests = () =>
        calls.filter((c) => c.url === `${machines}/srv/maintenance`).map((c) => c.body);
      await click("管理 hk-web");
      expect(document.body.textContent).not.toMatch(/自动更新|立即更新|卸载|解绑/);
      await click("高级选项");
      await click("自动更新");
      await advance();
      expect(document.querySelector('[aria-label="自动更新"]')?.getAttribute("aria-checked")).toBe(
        "true",
      );
      await click("自动更新");
      await click("立即更新");
      expect(requests()).toEqual([
        { action: "enable_updates" },
        { action: "disable_updates" },
        { action: "update" },
      ]);
      await click("卸载");
      expect(document.body.textContent).toContain("卸载「hk-web」上的拾光服务并解绑？");
      expect(document.body.textContent).toContain("工作区将保留");
      await click("取消");
      await click("卸载");
      expect(requests()).toHaveLength(3);
      await click("确认卸载");
      expect(requests()[3]).toEqual({ action: "uninstall", confirm: "srv" });
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(document.body.textContent).toContain("卸载请求已受理");
      expect(document.body.textContent).not.toMatch(/卸载成功|已卸载/);
    });

    it("keeps Companion separate and only switches Home after confirmation", async () => {
      const { calls } = await openDevices([machineFixture, server, companion]);
      expect(container.textContent).toContain("我的设备");
      await click("管理 laptop");
      await click("高级选项");
      expect(document.body.textContent).not.toMatch(/设为专属电脑|转为受管服务器/);
      await click("关闭");
      await click("管理 hk-web");
      await click("高级选项");
      expect(document.body.textContent).not.toContain("设为默认");
      await click("设为专属电脑");
      expect(document.body.textContent).toContain("「amiri」将转为受管服务器");
      expect(calls.some((call) => call.method === "PATCH")).toBe(false);
      await click("设为专属电脑");
      expect(calls.find((call) => call.method === "PATCH")).toEqual({
        url: `${machines}/srv`,
        method: "PATCH",
        body: { role: "primary" },
      });
    });

    it("renames the selected device without exposing unavailable features", async () => {
      const { calls } = await openDevices([machineFixture, server]);
      await click("管理 hk-web");
      expect(document.body.textContent).not.toMatch(/浏览器画面|远程桌面|未开放/);
      await click("重命名");
      const name = document.body.querySelector<HTMLInputElement>('input[aria-label="设备名称"]')!;
      expect(name.value).toBe(server.name);
      await setInputValue(name, "  ");
      await click("保存");
      expect(calls.some((call) => call.method === "PATCH")).toBe(false);
      await setInputValue(name, "  backup  ");
      await click("保存");
      expect(calls.find((call) => call.method === "PATCH")).toEqual({
        url: `${machines}/srv`,
        method: "PATCH",
        body: { name: "backup" },
      });
    });

    it.each([
      ["darwin", "/api/machine/install.sh"],
      ["win32", "/api/machine/install.ps1"],
    ])(
      "keeps the legacy installer for %s re-pairing on a Go-enabled deployment",
      async (platform, script) => {
        await openDevices([{ ...server, role: "companion", platform }]);
        await click("管理 hk-web");
        await click("高级选项");
        await click("重新配对");
        await click("重新配对");
        expect(document.body.textContent).toContain(script);
        expect(document.body.textContent).toContain("需 Node.js ≥ 22");
        expect(document.body.textContent).not.toMatch(
          /install-linux|--user|--replace|高级选项|非 root 账号/,
        );
        if (platform === "darwin") {
          await click("本机 SSH 命令");
          await setInputValue(
            document.body.querySelector<HTMLInputElement>('input[aria-label="SSH 目标"]')!,
            "user@host",
          );
          expect(document.body.textContent).toContain(script);
        } else {
          expect(document.body.textContent).not.toContain("本机 SSH 命令");
        }
      },
    );

    it("uses explicit replacement only for confirmed Go re-pairing and ignores the old connection", async () => {
      const { calls, polls } = await openDevices([server]);
      vi.setSystemTime(Date.parse(futureExpiry) - 1500);
      await click("管理 hk-web");
      await click("高级选项");
      await click("重新配对");
      expect(calls.some((call) => call.method === "POST")).toBe(false);
      await click("重新配对");
      expect(calls.find((call) => call.method === "POST")?.url).toBe(`${machines}/srv/pairing`);
      expect(document.body.textContent).toContain("--user dedicated --replace");
      expect(document.body.textContent).not.toContain("已上线");
      await advance(2100);
      expect(document.body.textContent).toContain("配对码已过期");
      expect(polls()).toHaveLength(0);
    });
  });
});
