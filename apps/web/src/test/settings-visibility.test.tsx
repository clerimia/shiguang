import type { Bootstrap, Member } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAgent } from "@ui-sdk/react/agent";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { CompanionDialog } from "../components/CompanionDialog";
import { ToastProvider } from "../components/toast";
import { CareContext, resolveSettingsSection, visibleSettingsSections } from "../lib/care";
import { setCareMemberId } from "../lib/api";
import { MemoriesPage } from "../pages/MemoriesPage";
import { SettingsPage } from "../pages/SettingsPage";

vi.mock("../components/Layout", async () => ({
  AppLayout: (await import("react-router-dom")).Outlet,
}));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeMember = (overrides: Partial<Member> = {}): Member => {
  const now = new Date().toISOString();
  return {
    id: "u_123456789012345678901",
    email: "mom@example.test",
    display_name: "妈妈",
    role: "member",
    ui_density: "simple",
    font_scale: "large",
    care_visible: true,
    allow_external_tools: false,
    daily_token_limit: null,
    status: "active",
    created_at: now,
    updated_at: now,
    ...overrides,
  };
};

describe("settings visibility and parent simple mode", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((callback) => {
      act(callback);
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    notifyManager.setNotifyFunction((callback) => callback());
    container.remove();
    setCareMemberId(null);
    vi.unstubAllGlobals();
  });

  it("redirects /inspector to settings without loading retired sections", async () => {
    const me = makeMember({ role: "admin", ui_density: "standard" });
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        paths.push(url);
        if (url === "/api/bootstrap")
          return jsonResponse({
            me,
            companion: { name: "小光", focus_areas: [], quiet_mode: true },
          });
        return jsonResponse({ members: [me] });
      }),
    );
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/inspector"]}>
            <ToastProvider>
              <Suspense fallback={null}>
                <App />
              </Suspense>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("通用"));
    expect(container.textContent).not.toMatch(/每日简报|透明视界/);
    expect(paths.some((path) => /inspector|briefings/.test(path))).toBe(false);
  });

  it("offers import only to the owner and rejects invalid files before upload", async () => {
    const me = makeMember();
    const bootstrap = { me, companion: { name: "小光" } };
    queryClient.setQueryData(["bootstrap", "self"], bootstrap);
    const fetchMock = vi.fn(async (url: string) =>
      jsonResponse(url === "/api/bootstrap" ? bootstrap : { folders: [], content_md: "" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const render = (care: boolean) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <ToastProvider>
                <CareContext.Provider
                  value={{
                    isCareView: care,
                    careMember: care ? me : null,
                    careMemberId: care ? me.id : null,
                    viewMemberId: care ? me.id : "self",
                    viewScope: care ? me.id : "self",
                    setCareMember: vi.fn(),
                  }}
                >
                  <MemoriesPage />
                </CareContext.Provider>
              </ToastProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    await render(true);
    expect(container.querySelector('[aria-label="记忆操作"]')).toBeNull();
    await render(false);
    const agent = createAgent();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="记忆操作"]')!.click(),
    );
    const menu = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "导入文件",
    );
    expect(menu).toBeTruthy();
    await act(async () => menu!.click());
    expect(agent.snapshot().map((item) => item.label)).toContain("导入后整理");
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    for (const [name, size, reason] of [
      ["legacy.doc", 1, "DOCX"],
      ["large.pdf", 10485761, "10 MB"],
      ["empty.md", 0, "文件为空"],
    ] as const) {
      const file = new File([new Uint8Array(size)], name);
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(
        reason,
      );
      expect(
        [...document.querySelectorAll("button")].find((item) => item.textContent === "导入")
          ?.disabled,
      ).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalledWith("/api/memories/import", expect.anything());
  });

  it("keeps the linked import revision open through navigation until dismissed", async () => {
    const me = makeMember();
    const now = new Date().toISOString();
    queryClient.setQueryData(["bootstrap", "self"], { me, companion: { name: "小光" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        jsonResponse(
          url === "/api/memories"
            ? { folders: [] }
            : {
                title: "阅读",
                path: "偏好/阅读.md",
                content_md: "新内容",
                updated_at: now,
                version: 2,
                references: [],
                revisions: [
                  {
                    id: "rev_1",
                    source_run_id: "task_1",
                    prev_md: null,
                    next_md: "导入的内容",
                    created_at: now,
                  },
                ],
              },
        ),
      ),
    );
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/memories?path=偏好/阅读.md&diff=task_1"]}>
            <ToastProvider>
              <MemoriesPage />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("导入的内容"),
    );
    await act(async () =>
      [...document.querySelectorAll("button")].find((item) => item.textContent === "关闭")!.click(),
    );
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  });

  it("edits the visible profile against the version opened before a refresh", async () => {
    const me = makeMember();
    queryClient.setQueryData(["bootstrap", "self"], { me, companion: { name: "小光" } });
    const key = ["memory", "self", "PROFILE.md"];
    const profile = {
      path: "PROFILE.md",
      version: 3,
      content_md: "旧内容\n\n<!-- shiguang source: system -->\n",
    };
    const saved: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/memories")
          return jsonResponse({ folders: [{ name: "旅行", files: [] }] });
        if (url === "/api/memories/file" && init.method === "PUT") {
          saved.push(JSON.parse(String(init.body)));
          return jsonResponse({ file: { ...profile, version: 4 } }, 409);
        }
        return jsonResponse(profile);
      }),
    );
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <MemoriesPage />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("旧内容"));
    expect(container.textContent).toContain("我对妈妈的了解");
    expect(container.textContent).toContain("旅行");
    expect(container.textContent).not.toMatch(/shiguang source|MEMORY\.md/);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="编辑档案"]')!.click(),
    );
    const editor = container.querySelector("textarea")!;
    expect(editor.value).toBe("旧内容");
    await act(async () => {
      queryClient.setQueryData(key, { ...profile, version: 4 });
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        editor,
        "我的草稿",
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "保存")!.click(),
    );
    await vi.waitFor(() =>
      expect(saved).toEqual([{ path: "PROFILE.md", content_md: "我的草稿", expected_version: 3 }]),
    );
    expect(editor.value).toBe("我的草稿");
  });

  it("offers named controls and skips optional onboarding steps in one request", async () => {
    const me = makeMember({ ui_density: "standard" });
    const bootstrap: Bootstrap = {
      me,
      deployment_mode: "household",
      needs_onboarding: true,
      server_time: me.created_at,
      companion: {
        name: "",
        avatar_url: null,
        quiet_mode: true,
        briefing_time: "07:30",
        focus_areas: [],
        created_at: me.created_at,
        updated_at: me.updated_at,
      },
    };
    const fetchMock = vi.fn(async (_path: string, _init: RequestInit) =>
      jsonResponse({ ok: true }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const agent = createAgent();
    const close = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <CompanionDialog bootstrap={bootstrap} onClose={close} />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    const labels = agent.snapshot().map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(["怎么称呼你", "给助手起个名字"]));
    const click = async (text: string) => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => item.textContent === text,
      );
      expect(button).toBeTruthy();
      await act(async () => {
        button!.click();
      });
    };
    await click("下一步");
    expect(document.body.textContent).toContain("希望我记住的事");
    await click("跳过");
    expect(document.body.textContent).toContain("安静模式");
    await click("跳过");
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/onboarding/complete");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body))).toEqual({
      user_display_name: "妈妈",
      companion_name: "拾光",
    });
  });

  it("filters allowed settings sections by role and density", () => {
    expect(visibleSettingsSections({ role: "admin", ui_density: "standard" })).toEqual([
      "account",
      "model",
      "connectors",
      "general",
    ]);
    expect(visibleSettingsSections({ role: "member", ui_density: "simple" })).toEqual([
      "account",
      "general",
    ]);
    expect(visibleSettingsSections({ role: "member", ui_density: "standard" })).toEqual([
      "account",
      "general",
    ]);
  });

  it("hides engineering settings, prevents admin-only queries, redirects forbidden sections, and toggles care_visible/font_scale", async () => {
    let me = makeMember();
    const calls: Array<{
      path: string;
      method: string;
      body?: unknown;
      careHeader: string | null;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        const path = String(url);
        const method = init?.method ?? "GET";
        const careHeader = new Headers(init?.headers).get("X-Care-Member");
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ path, method, body, careHeader });

        if (path === "/api/bootstrap") {
          const payload: Bootstrap = {
            deployment_mode: "household",
            me,
            care_admin_name: "小明",
            companion: {
              name: "拾光",
              avatar_url: null,
              focus_areas: [],
              quiet_mode: true,
              briefing_time: "07:30",
              created_at: me.created_at,
              updated_at: me.updated_at,
            },
            needs_onboarding: false,
            server_time: me.updated_at,
          };
          return jsonResponse(payload);
        }
        if (path === "/api/push/config") return jsonResponse({ preferences: { enabled: false } });
        if (path === "/api/me/preferences" && method === "PATCH") {
          me = { ...me, ...(body as Partial<Member>) };
          return jsonResponse(me);
        }
        return jsonResponse({ error: { code: "FORBIDDEN", message: "无权限" } }, 403);
      }),
    );

    const renderSettings = async (url: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[url]}>
              <ToastProvider>
                <Routes>
                  <Route path="/settings" element={<SettingsPage />} />
                </Routes>
              </ToastProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    };

    // Accessing an admin-only section directly redirects back to /settings without firing 403 calls
    await renderSettings("/settings?section=model");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("账号与安全");
    });

    const requestedPaths = calls.map((c) => c.path);
    expect(requestedPaths).toEqual(["/api/bootstrap"]);
    expect(requestedPaths).not.toContain("/api/briefings");
    expect(requestedPaths).not.toContain("/api/inspector/overview?limit=20");
    expect(requestedPaths).not.toContain("/api/household/members");

    expect(container.textContent).toContain("账号与安全");
    expect(container.textContent).toContain("通用");
    expect(container.textContent).not.toContain("每日简报");
    expect(container.textContent).not.toContain("家庭成员");
    expect(container.textContent).not.toContain("模型与用量");
    expect(container.textContent).not.toContain("透明视界");
    expect(container.textContent).not.toContain("快捷键");
    expect(container.textContent).not.toContain("老人模式");

    // Enter Account & Security section
    const accountBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("账号与安全"),
    )!;
    await act(async () => {
      accountBtn.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelector("#settings-care-visible")).toBeTruthy();
    });

    expect(container.textContent).toContain("mom@example.test");
    expect(container.textContent).toContain("家庭协管 · 小明");

    const careSwitch = container.querySelector<HTMLButtonElement>("#settings-care-visible")!;
    expect(careSwitch.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      careSwitch.click();
    });

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="返回"]')!.click(),
    );
    await act(async () =>
      [...container.querySelectorAll("button")].find((btn) => btn.textContent === "通用")!.click(),
    );
    expect(container.textContent).not.toContain("快捷键");
    const normalRadio = [...container.querySelectorAll('[data-slot="radio"]')].find(
      (el) => el.textContent === "标准",
    ) as HTMLElement;
    await act(async () => {
      normalRadio.click();
    });

    await vi.waitFor(() => {
      const prefCalls = calls.filter((c) => c.path === "/api/me/preferences");
      expect(prefCalls).toHaveLength(2);
    });

    const prefCalls = calls.filter((c) => c.path === "/api/me/preferences");
    expect(prefCalls[0]).toMatchObject({ body: { care_visible: false }, careHeader: null });
    expect(prefCalls[1]).toMatchObject({ body: { font_scale: "normal" }, careHeader: null });
  });

  const admin = makeMember({ role: "admin", ui_density: "standard", font_scale: "normal" });
  const companion = { name: "拾光", quiet_mode: true, focus_areas: [] };
  const model = {
    provider: "openai",
    source: "ui",
    masked_key: "sk-••••1234",
    base_url: "https://api.openai.com/v1",
    model: "test",
    daily_token_budget: null,
  };
  const settings = {
    "/api/bootstrap": { deployment_mode: "solo", me: admin, companion },
    "/api/profile": { model_tier: null, cost_tier: null },
    "/api/settings/model": model,
    "/api/settings/usage": {
      today: { calls: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0 },
      daily: [],
      daily_token_budget: null,
    },
    "/api/settings/connectors": {
      email: { enabled: false, source: "none", from_email: "me@example.test" },
      search: { enabled: true, source: "env" },
    },
    "/api/memories/file": {
      path: "instructions/instructions.md",
      version: 4,
      content_md: "原文",
      updated_at: admin.updated_at,
      revisions: [],
    },
    "/api/push/config": {
      vapid_configured: false,
      preferences: {
        enabled: false,
        categories: { approval: true, briefing: true, proactive: true },
      },
    },
  };
  async function show(section: string, overrides: Record<string, unknown> = {}, care = false) {
    const responses: Record<string, unknown> = { ...settings, ...overrides };
    const calls: Array<{ path: string; method: string; body: unknown; member: string | null }> = [];
    const member = care ? makeMember({ id: "u_care" }) : null;
    const id = member?.id ?? null;
    setCareMemberId(id);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const path = url.split("?")[0]!;
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ path, method, body, member: new Headers(init.headers).get("X-Care-Member") });
        const data = responses[method + " " + path] ?? responses[path];
        if (path === "/api/push/preferences") return jsonResponse({ preferences: body });
        if (data instanceof Response) return data.clone();
        return data ? jsonResponse(data) : jsonResponse({}, 404);
      }),
    );
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/settings?section=" + section]}>
            <CareContext.Provider
              value={{
                isCareView: care,
                careMemberId: id,
                careMember: member,
                viewScope: id ?? "self",
                viewMemberId: id ?? admin.id,
                setCareMember: vi.fn(),
              }}
            >
              <ToastProvider>
                <SettingsPage />
              </ToastProvider>
            </CareContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.querySelector("h1")).toBeTruthy());
    return calls;
  }
  const click = async (name: string) => {
    const el = [
      ...document.querySelectorAll<HTMLElement>("button,[role=radio],[role=switch]"),
    ].find((btn) => btn.getAttribute("aria-label") === name || btn.textContent === name);
    expect(el, name).toBeTruthy();
    await act(async () => el!.click());
  };
  it("maps old and forbidden links before mounting any section", () => {
    const raw = [
      null,
      "account",
      "household",
      "companion",
      "general",
      "model",
      "connectors",
      "inspector",
      "shortcuts",
      "briefing",
      "unknown",
      "",
    ];
    for (const me of [admin, makeMember(), makeMember({ ui_density: "standard" })]) {
      const isAdmin = me.role === "admin";
      expect(raw.map((value) => resolveSettingsSection(value, me))).toEqual([
        null,
        "account",
        "account",
        "general",
        "general",
        isAdmin ? "model" : null,
        isAdmin ? "connectors" : null,
        isAdmin ? "model" : null,
        me.ui_density === "simple" ? null : "general",
        "briefing",
        null,
        null,
      ]);
    }
  });
  it.each(["passcode", "email_otp"])(
    "shows the solo invitation only with OTP (%s)",
    async (auth_mode) => {
      const calls = await show("household", { "/api/auth/config": { auth_mode } });
      await vi.waitFor(() => expect(container.textContent).toContain("退出登录"));
      if (auth_mode === "email_otp")
        await vi.waitFor(() => expect(container.textContent).toContain("邀请家人"));
      expect(container.textContent).not.toContain("家庭成员");
      expect(container.textContent?.match(/邀请家人/g)?.length ?? 0).toBe(
        auth_mode === "passcode" ? 0 : 1,
      );
      expect(calls.map((c) => c.path)).not.toContain("/api/household/members");
    },
  );
  it("keeps connector and model requests out of member navigation", async () => {
    const calls = await show("connectors", {
      "/api/bootstrap": { me: makeMember({ ui_density: "standard" }), companion },
    });
    expect(container.textContent).toContain("通用");
    expect(calls.map((c) => c.path)).toEqual(["/api/bootstrap"]);
  });
  it("shows a masked placeholder, tests without saving, and validates provider changes", async () => {
    const agent = createAgent();
    const calls = await show("model", { "/api/settings/model/test": { ok: true, latency_ms: 39 } });
    await vi.waitFor(() => expect(container.querySelector("input[type=password]")).toBeTruthy());
    const input = container.querySelector<HTMLInputElement>("input[type=password]")!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe(model.masked_key);
    expect(agent.snapshot().map((x) => x.label)).toEqual(
      expect.arrayContaining(["提供商", "模型名", "模型测试连接"]),
    );
    await click("模型测试连接");
    await vi.waitFor(() => expect(container.textContent).toContain("已连通 · 39ms"));
    await click("兼容端点");
    expect(container.querySelector('[aria-label="Base URL"]')?.getAttribute("aria-invalid")).toBe(
      "true",
    );
    expect(container.querySelector<HTMLButtonElement>('[aria-label="保存模型"]')?.disabled).toBe(
      true,
    );
    await click("Mock");
    expect(container.querySelector("input[type=password]")).toBeNull();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });
  it("clears only the override and hides untrusted test errors", async () => {
    const calls = await show("model", {
      "/api/settings/model/test": { ok: false, error: "trace private-key" },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("清除"));
    await click("模型测试连接");
    await vi.waitFor(() => expect(container.textContent).toContain("请求失败"));
    expect(container.textContent).not.toContain("private-key");
    await click("清除");
    await click("保存模型");
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ api_key: "" }),
    );
  });
  it("allows re-entry after decryption failure", async () => {
    await show("model", {
      "/api/settings/model": jsonResponse(
        { error: { code: "SECRET_DECRYPT_FAILED", message: "失效" } },
        409,
      ),
    });
    await vi.waitFor(() => expect(container.textContent).toContain("密钥失效"));
    expect(container.querySelector("input[type=password]")?.getAttribute("aria-invalid")).toBe(
      "true",
    );
  });
  it("scopes usage and memory to care, keeping settings read-only except assistant preferences", async () => {
    const calls = await show(
      "model",
      {
        "/api/auth/config": { auth_mode: "passcode" },
        "/api/companion": { ...companion, quiet_mode: false },
      },
      true,
    );
    await vi.waitFor(() => expect(container.textContent).toContain("暂无用量记录"));
    expect(
      container.querySelector(
        "input:not([aria-hidden]), [aria-label=保存模型], [aria-label=模型测试连接]",
      ),
    ).toBeNull();
    expect(container.textContent).not.toMatch(/应用|探测恢复/);
    await click("返回");
    await click("连接器");
    await vi.waitFor(() => expect(container.querySelector("textarea")?.readOnly).toBe(true));
    expect(container.querySelector("input,[role=switch]")).toBeNull();
    expect(container.querySelector("[aria-label^=保存]")).toBeNull();
    expect(container.textContent).not.toContain("测试连接");
    await click("返回");
    await click("通用");
    await vi.waitFor(() => expect(container.textContent).toContain("助手名称"));
    expect(container.textContent).not.toMatch(/我的称呼|允许通知|字号/);
    expect(
      Object.fromEntries(
        calls.filter((c) => c.path.startsWith("/api/settings/")).map((c) => [c.path, c.member]),
      ),
    ).toEqual({
      "/api/settings/model": null,
      "/api/settings/usage": "u_care",
      "/api/settings/connectors": null,
    });
    expect(calls.find((c) => c.path.includes("memories"))?.member).toBe("u_care");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    await click("默认保持安静");
    await click("保存");
    await vi.waitFor(() =>
      expect(calls.find((c) => c.path === "/api/companion")).toMatchObject({
        member: "u_care",
        method: "PUT",
        body: { quiet_mode: false },
      }),
    );
    await click("返回");
    await click("账号与安全");
    await vi.waitFor(() =>
      expect(calls.find((c) => c.path === "/api/auth/config")?.member).toBeNull(),
    );
  });
  it("tests and saves a single connector without submitting the other key", async () => {
    const calls = await show("connectors", {
      "/api/settings/connectors/test": { ok: true, latency_ms: 120 },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("网页搜索"));
    await click("启用邮件");
    const key = container.querySelector<HTMLInputElement>('[aria-label="邮件 API Key"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        key,
        "test-value",
      );
      key.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("邮件测试连接");
    await vi.waitFor(() => expect(container.textContent).toContain("已连通 · 120ms"));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      connector: "email",
      enabled: true,
      api_key: "test-value",
    });
    await click("保存邮件");
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
        email: { enabled: true, api_key: "test-value" },
      }),
    );
  });
  it("applies a zero budget independently and triggers recovery", async () => {
    const calls = await show("model", { "/api/model/probe": { status: "recovered" } });
    await vi.waitFor(() => expect(container.querySelector("input[type=number]")).toBeTruthy());
    const budget = container.querySelector("input[type=number]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(budget, "0");
      budget.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("应用");
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ daily_token_budget: 0 }),
    );
    await click("探测恢复");
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.path).toBe("/api/model/probe"),
    );
  });
  it("saves instructions with the opened version via Ctrl+S and keeps the draft on conflict", async () => {
    const calls = await show("connectors", { "PUT /api/memories/file": jsonResponse({}, 409) });
    await vi.waitFor(() => expect(container.querySelector("textarea")).toBeTruthy());
    const editor = container.querySelector("textarea")!;
    await act(async () => {
      editor.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        editor,
        "草稿",
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("文件已在别处更新"));
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
      path: "instructions/instructions.md",
      expected_version: 4,
      content_md: "草稿",
    });
    await click("保留我的草稿");
    expect(editor.value).toBe("草稿");
  });
  it("saves both names through the matching endpoints and refreshes bootstrap", async () => {
    const calls = await show("companion", {
      "/api/me/preferences": admin,
      "/api/companion": companion,
    });
    await vi.waitFor(() => expect(container.textContent).toContain("助手名称"));
    await act(async () => {
      for (const [label, value] of [
        ["我的称呼", "小明"],
        ["助手名称", "小光"],
      ]) {
        const field = container.querySelector('[aria-label="' + label + '"]')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await click("保存");
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.path === "/api/bootstrap")).toHaveLength(2),
    );
    expect(calls.find((c) => c.path === "/api/me/preferences")).toMatchObject({
      method: "PATCH",
      body: { display_name: "小明" },
      member: null,
    });
    expect(calls.find((c) => c.path === "/api/companion")).toMatchObject({
      method: "PUT",
      body: { name: "小光" },
      member: null,
    });
  });
  it.each(["granted", "denied", "ios"])(
    "handles notification permissions and foreground fallback (%s)",
    async (state) => {
      const notification = {
        permission: "default",
        requestPermission: vi.fn(async () => (notification.permission = state)),
      };
      vi.stubGlobal("Notification", notification);
      if (state === "ios") {
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
        vi.stubGlobal("matchMedia", () => ({ matches: false }));
      }
      const calls = await show("general");
      await vi.waitFor(() =>
        expect(container.querySelector('[aria-label="允许通知"]')?.hasAttribute("disabled")).toBe(
          state === "ios",
        ),
      );
      if (state !== "ios") await click("允许通知");
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          state === "ios" ? "需添加到主屏幕" : state === "denied" ? "浏览器已阻止" : "仅前台提醒",
        ),
      );
      if (state === "granted") {
        expect(container.textContent).toContain("需要审批");
        await click("每日简报");
        await vi.waitFor(() =>
          expect(calls.at(-1)?.body).toMatchObject({
            enabled: true,
            categories: { briefing: false },
          }),
        );
      } else expect(calls.some((c) => c.method === "PUT")).toBe(false);
    },
  );
});
