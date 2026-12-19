import type { Bootstrap, Member } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAgent } from "@ui-sdk/react/agent";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { CompanionDialog } from "../components/CompanionDialog";
import { ToastProvider } from "../components/toast";
import { CareContext, visibleSettingsSections } from "../lib/care";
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
    container.remove();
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
    await vi.waitFor(() => expect(container.textContent).toContain("助手资料"));
    expect(container.textContent).not.toMatch(/每日简报|透明视界/);
    expect(paths.some((path) => /inspector|briefings/.test(path))).toBe(false);
  });

  it("offers import only to the owner and rejects invalid files before upload", async () => {
    const me = makeMember();
    queryClient.setQueryData(["bootstrap", "self"], { me, companion: { name: "小光" } });
    const fetchMock = vi.fn(async () => jsonResponse({ folders: [], content_md: "" }));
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
                    viewMemberId: "self",
                    viewScope: "self",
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
      "household",
      "companion",
      "model",
      "shortcuts",
    ]);
    expect(visibleSettingsSections({ role: "member", ui_density: "simple" })).toEqual([
      "account",
      "companion",
    ]);
    expect(visibleSettingsSections({ role: "member", ui_density: "standard" })).toEqual([
      "account",
      "companion",
      "shortcuts",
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
    expect(requestedPaths).not.toContain("/api/profile");
    expect(requestedPaths).not.toContain("/api/briefings");
    expect(requestedPaths).not.toContain("/api/inspector/overview?limit=20");
    expect(requestedPaths).not.toContain("/api/household/members");

    expect(container.textContent).toContain("账号与安全");
    expect(container.textContent).toContain("助手资料");
    expect(container.textContent).not.toContain("每日简报");
    expect(container.textContent).not.toContain("家庭成员");
    expect(container.textContent).not.toContain("模型与预算");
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
});
