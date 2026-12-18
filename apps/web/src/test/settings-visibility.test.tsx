import type { Bootstrap, Member } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { visibleSettingsSections } from "../lib/care";
import { SettingsPage } from "../pages/SettingsPage";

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
  });

  it("filters allowed settings sections by role and density", () => {
    expect(visibleSettingsSections({ role: "admin", ui_density: "standard" })).toEqual([
      "account",
      "household",
      "companion",
      "briefing",
      "model",
      "inspector",
      "shortcuts",
    ]);
    expect(visibleSettingsSections({ role: "member", ui_density: "simple" })).toEqual([
      "account",
      "companion",
      "briefing",
    ]);
    expect(visibleSettingsSections({ role: "member", ui_density: "standard" })).toEqual([
      "account",
      "companion",
      "briefing",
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
        if (path === "/api/briefings") {
          return jsonResponse({ briefing_time: "07:30", preference: "", items: [] });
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
    expect(requestedPaths).not.toContain("/api/inspector/overview?limit=20");
    expect(requestedPaths).not.toContain("/api/household/members");

    expect(container.textContent).toContain("账号与安全");
    expect(container.textContent).toContain("助手资料");
    expect(container.textContent).toContain("每日简报");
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
