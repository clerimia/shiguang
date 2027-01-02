import type { Bootstrap, ModelConfig } from "@shiguang/shared";
import { createAgent } from "@ui-sdk/react/agent";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { WelcomePage } from "../pages/WelcomePage";

const now = "2026-12-27T12:00:00.000Z";

const makeBootstrap = (needsOnboarding = true): Bootstrap => ({
  owner: { display_name: "", font_scale: "normal", updated_at: now },
  bot: {
    name: "拾光",
    avatar_url: null,
    briefing_time: "07:30",
    evening_briefing_time: "21:00",
    timezone: "Asia/Shanghai",
    created_at: now,
    updated_at: now,
  },
  needs_onboarding: needsOnboarding,
  onboarding_status: needsOnboarding ? "pending" : "completed",
  server_time: now,
});

const agent = createAgent();
const model: ModelConfig = {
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

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("WelcomePage", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((callback) => act(callback));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((callback) => callback());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function mount({
    config = model,
    bootstrap = makeBootstrap(),
    route = "/welcome",
    respond,
  }: {
    config?: ModelConfig;
    bootstrap?: Bootstrap;
    route?: string;
    respond?: (url: string, init?: RequestInit) => Response | undefined;
  } = {}) {
    const requests = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      const response = respond?.(path, init);
      if (response) return response;
      if (path === "/api/bootstrap") return jsonResponse(bootstrap);
      if (path === "/api/settings/model" && !init?.method) return jsonResponse(config);
      if (path === "/api/settings/capabilities/machines") return jsonResponse({ items: [] });
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", requests);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[route]}>
            <ToastProvider>
              <Routes>
                <Route path="/welcome" element={<WelcomePage />} />
                <Route path="/chat" element={<div>CHAT</div>} />
                <Route path="/login" element={<div>LOGIN</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toBeTruthy());
    return requests;
  }

  async function press(label: string) {
    const button = () =>
      Array.from(document.querySelectorAll("button")).find(
        (item) =>
          (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label && !item.disabled,
      );
    await vi.waitFor(() => expect(button(), `找不到可用的「${label}」`).toBeTruthy());
    await act(async () => button()!.click());
  }

  async function fill(label: string, text: string) {
    await act(async () => {
      const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[aria-label="${label}"]`,
      )!;
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function toTopics() {
    await fill("你的称呼", "小满");
    await press("继续");
    await press("继续");
    await press("继续");
  }

  it("skips only a verified real model and Escape returns to the last visited screen", async () => {
    await mount();
    const entries = agent.snapshot().filter((part) => !part.offPage && part.component !== "more");
    for (const part of entries) expect(part.label).toBeTruthy();
    expect(entries.map((part) => part.label)).toEqual(
      expect.arrayContaining(["你的称呼", "继续", "跳过初见"]),
    );
    await toTopics();
    await act(async () => {
      const result = await agent.act({ steps: [{ ref: "跳过这一步", action: "press" }] });
      expect(result.ok, result.error?.message).toBe(true);
    });
    await vi.waitFor(() => expect(container.textContent).toContain("连接你的 Linux 电脑"));
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.textContent).toContain("一聊就停不下来");
  });

  it.each([
    { ...model, provider: "mock" as const },
    { ...model, availability: "unconfigured" as const, configured: false, source: "none" as const },
    { ...model, availability: "blocked" as const, reason: "auth_failed" as const },
    { ...model, availability: "unverified" as const },
  ])(
    "lets $provider / $availability defer without reporting a connection or submitting",
    async (config) => {
      const requests = await mount({ config });
      await toTopics();
      await press("跳过这一步");
      await press("稍后设置");
      expect(container.textContent).toContain("连接你的 Linux 电脑");
      await press("返回");
      expect(container.textContent).toContain("测试并连接");
      expect(container.textContent).not.toContain("连接正常");
      expect(requests.mock.calls.some(([, init]) => !!init?.method)).toBe(false);
    },
  );

  it("keeps a draft when moving back from the second screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url) =>
        String(url) === "/api/bootstrap" ? jsonResponse(makeBootstrap()) : jsonResponse({}, 404),
      ),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/welcome"]}>
            <ToastProvider>
              <Routes>
                <Route path="/welcome" element={<WelcomePage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("初次见面"));
    const name = container.querySelector<HTMLInputElement>('input[aria-label="你的称呼"]');
    expect(name).toBeTruthy();
    await act(async () => {
      name!.value = "小明";
      name!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="继续"]')?.click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain("你想怎么叫我"));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')?.click();
    });
    await vi.waitFor(() =>
      expect(container.querySelector<HTMLInputElement>('input[aria-label="你的称呼"]')?.value).toBe(
        "小明",
      ),
    );
  });

  it("submits the whole-flow skip and leaves the welcome route", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) === "/api/bootstrap") return jsonResponse(makeBootstrap());
      if (String(url) === "/api/onboarding/complete" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ action: "skip" });
        return jsonResponse(makeBootstrap(false));
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/welcome"]}>
            <ToastProvider>
              <Routes>
                <Route path="/welcome" element={<WelcomePage />} />
                <Route path="/chat" element={<div>CHAT</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("初次见面"));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="跳过初见"]')?.click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain("跳过初见？"));
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "跳过")
        ?.click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain("CHAT"));
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/onboarding/complete")).toBe(
      true,
    );
  });

  it("re-enters in review mode without posting onboarding skip", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url) === "/api/bootstrap") return jsonResponse(makeBootstrap(false));
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/welcome?mode=review"]}>
            <ToastProvider>
              <Routes>
                <Route path="/welcome" element={<WelcomePage />} />
                <Route path="/chat" element={<div>CHAT</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("初次见面"));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')?.click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain("CHAT"));
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/onboarding/complete")).toBe(
      false,
    );
  });

  it("steps back to profile review alert on VERSION_CONFLICT", async () => {
    await mount({
      respond: (url, init) => {
        if (url === "/api/onboarding/complete" && init?.method === "POST") {
          return jsonResponse({ error: { code: "VERSION_CONFLICT", message: "版本冲突" } }, 409);
        }
        return undefined;
      },
    });
    await toTopics();
    await press("跳过这一步");
    await press("以后再说");
    await vi.waitFor(() => expect(container.textContent).toContain("我对你的了解"));
    await press("继续");
    await vi.waitFor(() => expect(container.textContent).toContain("我们从今天开始吧"));
    await press("开始");
    await vi.waitFor(() =>
      expect(container.textContent).toContain("画像已被修改，请重新核对或保留现有画像。"),
    );
  });

  it("omits avatar_url in review mode submit after selecting a preset avatar (DEF-01)", async () => {
    const initial = makeBootstrap(false);
    initial.owner.display_name = "小满";
    initial.bot.avatar_url = "https://example.test/old-avatar.png";
    let sentBody: unknown = null;
    await mount({
      bootstrap: initial,
      route: "/welcome?mode=review",
      respond: (url, init) => {
        if (url === "/api/settings/general" && init?.method === "PUT") {
          sentBody = JSON.parse(String(init.body));
          return jsonResponse({});
        }
        return undefined;
      },
    });
    await press("继续");
    await press("继续");
    await press("小狐");
    await press("继续");
    await press("跳过这一步");
    await press("以后再说");
    await vi.waitFor(() => expect(container.textContent).toContain("我对你的了解"));
    await press("继续");
    await press("保存");
    await vi.waitFor(() => expect(container.textContent).toContain("CHAT"));
    expect(sentBody).toEqual({
      owner_display_name: "小满",
      bot_name: "拾光",
    });
  });
});
