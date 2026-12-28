import type {
  Bootstrap,
  MachineInstallation,
  MachineInstallationStatus,
  MemoryFile,
  ModelConfig,
} from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppLayout } from "../components/Layout";
import { ToastProvider } from "../components/toast";
import { WelcomePage } from "../pages/WelcomePage";
import { ModelStep } from "../pages/welcome/ModelStep";
import { DEFAULT_PROFILE_SEED_MD, INSTALLATION_STORAGE_KEY } from "../pages/welcome/data";

const now = "2026-12-27T12:00:00.000Z";

const makeBootstrap = (
  onboardingStatus: Bootstrap["onboarding_status"],
  overrides?: Partial<Bootstrap>,
): Bootstrap => ({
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
  onboarding_status: onboardingStatus,
  needs_onboarding: onboardingStatus === "pending",
  server_time: now,
  ...overrides,
});

const makeProfile = (overrides?: Partial<MemoryFile>): MemoryFile => ({
  path: "PROFILE.md",
  folder: "",
  title: "PROFILE",
  content_md: DEFAULT_PROFILE_SEED_MD,
  version: 1,
  updated_by: "system",
  updated_at: now,
  source: null,
  references: [],
  revisions: [],
  ...overrides,
});

const makeModel = (overrides?: Partial<ModelConfig>): ModelConfig => ({
  configured: false,
  source: "none",
  masked_key: null,
  provider: "anthropic",
  base_url: "",
  model: "",
  thinking_level: null,
  daily_token_budget: null,
  availability: "unconfigured",
  reason: "not_configured",
  tier_models: { fast: "", balanced: "", deep: "" },
  ...overrides,
});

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
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

const findButton = (label: string, scope: ParentNode) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button,a")].find(
    (el) => el.getAttribute("aria-label") === label || el.textContent?.trim() === label,
  );

const clickButton = async (label: string, scope: ParentNode = document.body) => {
  const btn = findButton(label, scope);
  expect(btn, `button "${label}"`).toBeTruthy();
  await act(async () => {
    btn!.click();
  });
};

describe("Auth & onboarding routing gate", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    notifyManager.setNotifyFunction((cb) => act(cb));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    window.sessionStorage.clear();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((cb) => cb());
    queryClient.clear();
    container.remove();
    window.sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it("never flashes main shell on non-401 error and redirects pending users to /welcome", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url) => {
        if (String(url) === "/api/bootstrap") {
          if (fail) {
            return jsonResponse({ error: { code: "INTERNAL", message: "boom" } }, 503);
          }
          return jsonResponse(makeBootstrap("pending"));
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/chat"]}>
            <ToastProvider>
              <Routes>
                <Route path="/login" element={<div>LOGIN_PAGE</div>} />
                <Route path="/welcome" element={<div>WELCOME_PAGE</div>} />
                <Route element={<AppLayout />}>
                  <Route path="/chat" element={<div>MAIN_SHELL_CHAT</div>} />
                </Route>
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("无法连接服务"));
    expect(container.textContent).not.toContain("MAIN_SHELL_CHAT");

    fail = false;
    await clickButton("重试", container);
    await vi.waitFor(() => expect(container.textContent).toContain("WELCOME_PAGE"));
    expect(container.textContent).not.toContain("MAIN_SHELL_CHAT");
  });

  it("redirects 401 from protected routes to /login", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        jsonResponse({ error: { code: "UNAUTHORIZED", message: "未登录" } }, 401),
      ),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/stream"]}>
            <ToastProvider>
              <Routes>
                <Route path="/login" element={<div>LOGIN_PAGE</div>} />
                <Route element={<AppLayout />}>
                  <Route path="/stream" element={<div>MAIN_SHELL</div>} />
                </Route>
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("LOGIN_PAGE"));
    expect(container.textContent).not.toContain("MAIN_SHELL");
  });

  it("redirects terminal users visiting /welcome to /chat unless ?mode=review", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url) => {
        if (String(url) === "/api/bootstrap") return jsonResponse(makeBootstrap("completed"));
        if (String(url) === "/api/settings/model") return jsonResponse(makeModel());
        if (String(url).startsWith("/api/memories/file")) {
          return jsonResponse(
            makeProfile({
              version: 2,
              updated_by: "user",
              content_md:
                "# 我对你的了解\n\n## 自我介绍\n你好\n\n## 明确兴趣\n- 摄影\n\n## Bot 观察\n",
            }),
          );
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/welcome"]}>
            <ToastProvider>
              <Routes>
                <Route path="/welcome" element={<WelcomePage />} />
                <Route path="/chat" element={<div>CHAT_PAGE</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("CHAT_PAGE"));

    await act(async () => root.unmount());
    root = createRoot(container);
    queryClient.clear();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/welcome?mode=review"]}>
            <ToastProvider>
              <Routes>
                <Route path="/welcome" element={<WelcomePage />} />
                <Route path="/chat" element={<div>CHAT_PAGE</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("嗨，初次见面。"));
    expect(container.textContent).not.toContain("跳过初见");
    expect(container.textContent).toContain("返回设置");
  });
});

describe("WelcomePage 8-screen flow", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    notifyManager.setNotifyFunction((cb) => act(cb));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    window.sessionStorage.clear();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((cb) => cb());
    queryClient.clear();
    container.remove();
    window.sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  const renderWelcome = async (initialEntry = "/welcome") => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <ToastProvider>
              <Routes>
                <Route path="/welcome" element={<WelcomePage />} />
                <Route path="/chat" element={<div>CHAT_PAGE</div>} />
                <Route path="/login" element={<div>LOGIN_PAGE</div>} />
                <Route path="/memories" element={<div>MEMORIES_PAGE</div>} />
                <Route path="/settings" element={<div>SETTINGS_PAGE</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  };

  it("walks all 8 screens with topic expansion, max 8 limit, back preserving draft, and single complete call", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url === "/api/bootstrap") return jsonResponse(makeBootstrap("pending"));
        if (url === "/api/settings/model") return jsonResponse(makeModel());
        if (url === "/api/memories")
          return jsonResponse({
            core_index_path: "MEMORY.md",
            profile_path: "PROFILE.md",
            folders: [],
          });
        if (url.startsWith("/api/memories/file")) return jsonResponse(makeProfile());
        if (url === "/api/settings/capabilities/machines") return jsonResponse({ items: [] });
        if (url === "/api/onboarding/complete" && method === "POST") {
          return jsonResponse(makeBootstrap("completed"));
        }
        return jsonResponse({}, 404);
      }),
    );

    await renderWelcome();
    await vi.waitFor(() => expect(container.textContent).toContain("我怎么称呼你？"));

    // Screen 1 -> Screen 2 (owner name reflected immediately)
    await setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="你的称呼"]')!,
      "阿澈",
    );
    await clickButton("继续", container);
    await vi.waitFor(() => expect(container.textContent).toContain("阿澈，很高兴认识你。"));

    // Screen 2 -> Screen 3 (avatar groups)
    await setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="助手名字"]')!,
      "知夏",
    );
    await clickButton("继续", container);
    await vi.waitFor(() => expect(container.textContent).toContain("给知夏挑个头像吧。"));
    await clickButton("换一组", container);
    await clickButton("黑猫", container);
    await clickButton("继续", container);

    // Screen 4: topic expansion + max 8 cap
    await vi.waitFor(() => expect(container.textContent).toContain("让你一聊就停不下来？"));
    expect(container.textContent).not.toContain("街拍");
    await clickButton("摄影", container);
    await vi.waitFor(() => expect(container.textContent).toContain("街拍"));
    for (const topic of ["街拍", "胶片", "风光", "美食", "旅行", "阅读", "电影"]) {
      await clickButton(topic, container);
    }
    await clickButton("音乐", container);
    await vi.waitFor(() => expect(container.textContent).toContain("已选 8 项，可先取消一项。"));
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.textContent,
    ).toBe("摄影");

    // Advance to Screen 5 (model unconfigured) -> step skip advances ONLY to Screen 6
    await clickButton("继续", container);
    await vi.waitFor(() => expect(container.textContent).toContain("连接模型"));
    await clickButton("稍后设置", container);
    await vi.waitFor(() => expect(container.textContent).toContain("连接你的 Linux 电脑"));
    expect(calls.some((c) => c.url === "/api/onboarding/complete")).toBe(false);

    // Advance to Screen 7 -> edit inline -> go back -> confirm draft preserved
    await clickButton("以后再说", container);
    await vi.waitFor(() => expect(container.textContent).toContain("直接编辑内容"));
    await clickButton("直接编辑内容", container);
    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="初步了解内容"]',
    )!;
    const updatedMd = editor.value.replace("## 自我介绍\n\n", "## 自我介绍\n\n喜欢安静写作。\n\n");
    await setInputValue(editor, updatedMd);

    // Go back twice to Screen 5 and forward again; manual edit stays
    await clickButton("返回", container);
    await vi.waitFor(() => expect(container.textContent).toContain("连接你的 Linux 电脑"));
    await clickButton("以后再说", container);
    await vi.waitFor(() => expect(container.textContent).toContain("喜欢安静写作。"));

    // Screen 8 -> complete after the profile refresh.
    await vi.waitFor(() => expect(findButton("继续", container)?.disabled).toBe(false));
    await clickButton("继续", container);
    await vi.waitFor(() => expect(container.textContent).toContain("我们从今天开始吧。"));
    await clickButton("开始", container);

    await vi.waitFor(() => expect(container.textContent).toContain("CHAT_PAGE"));
    const completeCall = calls.find((c) => c.url === "/api/onboarding/complete");
    expect(completeCall?.body).toMatchObject({
      action: "complete",
      user_display_name: "阿澈",
      bot_name: "知夏",
      avatar: { kind: "preset", id: "warm-2" },
      profile: {
        mode: "initialize",
        expected_version: 1,
      },
    });
    expect(
      (completeCall?.body as { profile: { content_md: string } }).profile.content_md,
    ).toContain("喜欢安静写作。");
  });

  it("auto-skips the model step when ready and navigates back across the skipped step", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url) => {
        if (String(url) === "/api/bootstrap") return jsonResponse(makeBootstrap("pending"));
        if (String(url) === "/api/settings/model") {
          return jsonResponse(
            makeModel({
              configured: true,
              source: "ui",
              masked_key: "sk-***999",
              model: "claude-sonnet-4-6",
              availability: "ready",
              reason: undefined,
            }),
          );
        }
        if (String(url) === "/api/memories")
          return jsonResponse({
            core_index_path: "MEMORY.md",
            profile_path: "PROFILE.md",
            folders: [],
          });
        if (String(url) === "/api/settings/capabilities/machines")
          return jsonResponse({ items: [] });
        return jsonResponse({}, 404);
      }),
    );

    await renderWelcome();
    await vi.waitFor(() => expect(container.textContent).toContain("我怎么称呼你？"));
    await clickButton("继续", container);
    await clickButton("继续", container);
    await clickButton("继续", container);
    await vi.waitFor(() => expect(container.textContent).toContain("让你一聊就停不下来？"));
    await clickButton("跳过这一步", container);

    // Skips Screen 5 (model) straight to Screen 6 (machine)
    await vi.waitFor(() => expect(container.textContent).toContain("连接你的 Linux 电脑"));
    // Back skips Screen 5 straight to Screen 4
    await clickButton("返回", container);
    await vi.waitFor(() => expect(container.textContent).toContain("让你一聊就停不下来？"));
  });

  it("handles full skip separately from step skip", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, body });
        if (url === "/api/bootstrap") return jsonResponse(makeBootstrap("pending"));
        if (url === "/api/settings/model") return jsonResponse(makeModel());
        if (url === "/api/onboarding/complete") return jsonResponse(makeBootstrap("skipped"));
        return jsonResponse({}, 404);
      }),
    );

    await renderWelcome();
    await vi.waitFor(() => expect(container.textContent).toContain("跳过初见"));
    await clickButton("跳过初见", container);
    await vi.waitFor(() => expect(document.body.textContent).toContain("跳过初见？"));
    await clickButton("跳过", document.body);
    await vi.waitFor(() => expect(container.textContent).toContain("CHAT_PAGE"));
    expect(calls.find((c) => c.url === "/api/onboarding/complete")?.body).toEqual({
      action: "skip",
    });
  });

  const openProfilePreview = async () => {
    await renderWelcome();
    await vi.waitFor(() => expect(container.textContent).toContain("我怎么称呼你？"));
    await clickButton("继续", container);
    await clickButton("继续", container);
    await clickButton("继续", container);
    await clickButton("摄影", container);
    await clickButton("继续", container);
    await clickButton("以后再说", container);
  };

  const mockProfileOnboarding = (readProfile: () => Promise<Response>) => {
    const completeOnboarding = vi.fn<(body: unknown) => Response>(() =>
      jsonResponse(makeBootstrap("completed")),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === "/api/bootstrap") return jsonResponse(makeBootstrap("pending"));
        if (url === "/api/settings/model")
          return jsonResponse(makeModel({ availability: "ready" }));
        if (url === "/api/settings/capabilities/machines") return jsonResponse({ items: [] });
        if (url.startsWith("/api/memories/file")) return readProfile();
        if (url === "/api/onboarding/complete" && init?.method === "POST")
          return completeOnboarding(JSON.parse(String(init.body)));
        return jsonResponse({}, 404);
      }),
    );
    return completeOnboarding;
  };

  it("blocks onboarding while PROFILE is loading or failed and keeps the draft on retry", async () => {
    let resolveProfile!: (response: Response) => void;
    const firstRead = new Promise<Response>((resolve) => {
      resolveProfile = resolve;
    });
    const readProfile = vi
      .fn()
      .mockReturnValueOnce(firstRead)
      .mockImplementation(async () => jsonResponse(makeProfile()));
    const completeOnboarding = mockProfileOnboarding(readProfile);

    await openProfilePreview();
    expect(readProfile).toHaveBeenCalledTimes(1);
    expect(findButton("继续", container)?.disabled).toBe(true);
    await clickButton("继续", container);
    expect(container.textContent).not.toContain("我们从今天开始吧。");

    await act(async () => resolveProfile(jsonResponse({}, 503)));
    await vi.waitFor(() => expect(container.textContent).toContain("无法读取 PROFILE.md"));
    expect(findButton("继续", container)?.disabled).toBe(true);
    expect(container.textContent).toContain("摄影");
    expect(completeOnboarding).not.toHaveBeenCalled();

    await clickButton("重试", container);
    await vi.waitFor(() => expect(findButton("继续", container)?.disabled).toBe(false));
    await clickButton("继续", container);
    await clickButton("开始", container);
    await vi.waitFor(() => expect(completeOnboarding).toHaveBeenCalledTimes(1));
    expect(completeOnboarding).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: {
          mode: "initialize",
          expected_version: 1,
          content_md: expect.stringContaining("摄影"),
        },
      }),
    );
  });

  it("requires explicit preserve when a newer PROFILE is read after draft review", async () => {
    const currentProfile = makeProfile({
      version: 2,
      content_md: "另一端写入",
      updated_by: "user",
    });
    let resolveRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    const completeOnboarding = mockProfileOnboarding(
      vi
        .fn(async () => jsonResponse(makeProfile()))
        .mockReturnValueOnce(Promise.resolve(jsonResponse(makeProfile())))
        .mockReturnValueOnce(refresh),
    );

    await openProfilePreview();
    await vi.waitFor(() => expect(container.textContent).toContain("直接编辑内容"));
    await clickButton("继续", container);
    expect(container.textContent).toContain("我们从今天开始吧。");

    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: ["memory", "PROFILE.md"] });
    });
    await vi.waitFor(() => expect(findButton("开始", container)?.disabled).toBe(true));
    await clickButton("开始", container);
    await act(async () => resolveRefresh(jsonResponse(currentProfile)));
    await vi.waitFor(() => expect(container.textContent).toContain("PROFILE.md 已被其他操作更新"));
    expect(container.textContent).toContain("摄影");
    expect(findButton("继续", container)?.disabled).toBe(true);
    expect(completeOnboarding).not.toHaveBeenCalled();

    await clickButton("保留现有画像", container);
    expect(container.textContent).toContain(currentProfile.content_md);
    await clickButton("继续", container);
    await clickButton("开始", container);
    await vi.waitFor(() => expect(completeOnboarding).toHaveBeenCalledTimes(1));
    expect(completeOnboarding).toHaveBeenCalledWith(
      expect.objectContaining({ profile: { mode: "preserve" } }),
    );
  });

  it("keeps draft on 409 VERSION_CONFLICT and supports switching to preserve mode", async () => {
    let profileVersion = 1;
    let profileContent = DEFAULT_PROFILE_SEED_MD;
    let profileActor = "system";
    let completeAttempt = 0;
    const payloads: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === "/api/bootstrap") return jsonResponse(makeBootstrap("pending"));
        if (url === "/api/settings/model")
          return jsonResponse(makeModel({ availability: "ready", reason: undefined }));
        if (url === "/api/memories")
          return jsonResponse({
            core_index_path: "MEMORY.md",
            profile_path: "PROFILE.md",
            folders: [],
          });
        if (url === "/api/settings/capabilities/machines") return jsonResponse({ items: [] });
        if (url.startsWith("/api/memories/file")) {
          return jsonResponse(
            makeProfile({
              version: profileVersion,
              content_md: profileContent,
              updated_by: profileActor,
            }),
          );
        }
        if (url === "/api/onboarding/complete" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body));
          payloads.push(parsed);
          completeAttempt += 1;
          if (completeAttempt === 1) {
            profileVersion = 2;
            profileActor = "user";
            profileContent =
              "# 我对你的了解\n\n## 自我介绍\n另一端写入\n\n## 明确兴趣\n\n## Bot 观察\n";
            return jsonResponse(
              { error: { code: "VERSION_CONFLICT", message: "PROFILE.md 已被其他操作更新" } },
              409,
            );
          }
          return jsonResponse(makeBootstrap("completed"));
        }
        return jsonResponse({}, 404);
      }),
    );

    await renderWelcome();
    await vi.waitFor(() => expect(container.textContent).toContain("我怎么称呼你？"));
    await clickButton("继续", container);
    await clickButton("继续", container);
    await clickButton("继续", container);
    await clickButton("摄影", container);
    await clickButton("继续", container);
    await clickButton("以后再说", container);
    await vi.waitFor(() => expect(container.textContent).toContain("摄影"));
    await clickButton("继续", container);
    await clickButton("开始", container);

    await vi.waitFor(() => expect(container.textContent).toContain("PROFILE.md 已被其他操作更新"));
    expect(container.textContent).toContain("摄影");
    await vi.waitFor(() => expect(findButton("保留现有画像", container)).toBeTruthy());
    await clickButton("保留现有画像", container);
    await clickButton("继续", container);
    await clickButton("开始", container);

    await vi.waitFor(() => expect(container.textContent).toContain("CHAT_PAGE"));
    expect(payloads[1]).toMatchObject({ profile: { mode: "preserve" } });
  });

  it("persists only installation id (never pairing code or command) in sessionStorage", async () => {
    const ticket: MachineInstallation = {
      id: "inst_safe_1",
      role: "server",
      stage: "waiting",
      node_id: null,
      error: null,
      expires_at: "2099-01-01T00:00:00.000Z",
      pairing_code: "TOP_SECRET_PAIRING_CODE_XYZ",
      install_sh_path: "/api/machine/install-linux.sh",
    };
    const status: MachineInstallationStatus = {
      id: ticket.id,
      role: ticket.role,
      stage: "waiting",
      node_id: null,
      error: null,
      expires_at: ticket.expires_at,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        const path = String(url);
        if (path === "/api/bootstrap") return jsonResponse(makeBootstrap("pending"));
        if (path === "/api/settings/model")
          return jsonResponse(makeModel({ availability: "ready", reason: undefined }));
        if (path === "/api/memories")
          return jsonResponse({
            core_index_path: "MEMORY.md",
            profile_path: "PROFILE.md",
            folders: [],
          });
        if (path === "/api/settings/capabilities/machines") return jsonResponse({ items: [] });
        if (
          path === "/api/settings/capabilities/machines/installations" &&
          init?.method === "POST"
        ) {
          return jsonResponse(ticket, 201);
        }
        if (path === `/api/settings/capabilities/machines/installations/${ticket.id}`) {
          return jsonResponse(status);
        }
        return jsonResponse({}, 404);
      }),
    );

    await renderWelcome();
    await vi.waitFor(() => expect(container.textContent).toContain("我怎么称呼你？"));
    await clickButton("继续", container);
    await clickButton("继续", container);
    await clickButton("继续", container);
    await clickButton("跳过这一步", container);
    await vi.waitFor(() => expect(container.textContent).toContain("让拾光管理我的服务器"));

    await clickButton("让拾光管理我的服务器", container);
    await vi.waitFor(() => expect(document.body.textContent).toContain("需自备 Linux 主机"));
    await clickButton("获取安装命令", document.body);
    await vi.waitFor(() =>
      expect(window.sessionStorage.getItem(INSTALLATION_STORAGE_KEY)).toBe("inst_safe_1"),
    );

    const dump = JSON.stringify({
      session: { ...window.sessionStorage },
      local: { ...window.localStorage },
    });
    expect(dump).not.toContain("TOP_SECRET_PAIRING_CODE_XYZ");
    expect(dump).not.toContain("install-linux.sh");
    expect(dump).not.toContain("curl");
  });
});

describe("Welcome ModelStep test-and-save", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((cb) => act(cb));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((cb) => cb());
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  const renderStep = async (onReady: () => void) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ModelStep onReady={onReady} />
        </QueryClientProvider>,
      );
    });
  };

  it("tests the draft first, saves, verifies the saved config, and advances on the first click", async () => {
    const calls: string[] = [];
    let saved = false;
    let verified = false;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          init?.body && typeof init.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        if (url === "/api/settings/model" && method === "GET") {
          calls.push("GET config");
          return jsonResponse(
            makeModel({
              configured: saved,
              source: saved ? "ui" : "none",
              masked_key: saved ? "sk-***999" : null,
              availability: !saved ? "unconfigured" : verified ? "ready" : "unverified",
              reason: !saved ? "not_configured" : undefined,
            }),
          );
        }
        if (url === "/api/settings/model" && method === "PUT") {
          calls.push("PUT config");
          saved = true;
          verified = false;
          return jsonResponse(
            makeModel({ configured: true, source: "ui", availability: "unverified" }),
          );
        }
        if (url === "/api/settings/model/test" && method === "POST") {
          const isDraft = Object.keys(body ?? {}).length > 0;
          calls.push(isDraft ? "POST test draft" : "POST test saved");
          if (!isDraft) verified = true;
          return jsonResponse({ ok: true, latency_ms: 12 });
        }
        return jsonResponse({}, 404);
      }),
    );

    const onReady = vi.fn();
    await renderStep(onReady);
    await vi.waitFor(() => expect(container.textContent).toContain("测试并保存"));

    await setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="模型 API Key"]')!,
      "sk-test-123456",
    );
    await setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="模型名"]')!,
      "claude-sonnet-4-6",
    );
    await clickButton("测试并保存", container);

    await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
    expect(calls.slice(1)).toEqual([
      "POST test draft",
      "PUT config",
      "POST test saved",
      "GET config",
    ]);
    expect(container.textContent).not.toContain("待验证");
  });

  it("never saves when the draft test fails", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/settings/model" && method === "GET") return jsonResponse(makeModel());
        if (url === "/api/settings/model/test") {
          calls.push("POST test draft");
          return jsonResponse({ ok: false, latency_ms: 5, reason: "auth_failed" });
        }
        if (method === "PUT") calls.push("PUT config");
        return jsonResponse({}, 404);
      }),
    );

    const onReady = vi.fn();
    await renderStep(onReady);
    await vi.waitFor(() => expect(container.textContent).toContain("测试并保存"));
    await setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="模型 API Key"]')!,
      "sk-bad-123456",
    );
    await clickButton("测试并保存", container);

    await vi.waitFor(() => expect(container.textContent).toContain("鉴权失败"));
    expect(calls).toEqual(["POST test draft"]);
    expect(onReady).not.toHaveBeenCalled();
  });
});
