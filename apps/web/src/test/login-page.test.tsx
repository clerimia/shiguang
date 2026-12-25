import type { AuthConfig, Bootstrap } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { LoginPage } from "../pages/LoginPage";

const makeBootstrap = (): Bootstrap => {
  const now = new Date().toISOString();
  return {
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
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const setInputValue = async (input: HTMLInputElement, value: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

describe("LoginPage (single-user passcode)", () => {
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

  it("supports passcode login and redirects to /", async () => {
    let authed = false;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      if (path === "/api/auth/config") {
        return jsonResponse({
          auth_mode: "passcode",
          configured: true,
          has_session_cookie: false,
        } satisfies AuthConfig);
      }
      if (path === "/api/auth/login" && init?.method === "POST") {
        authed = true;
        return jsonResponse({ ok: true, needs_onboarding: false });
      }
      if (path === "/api/bootstrap") {
        return authed
          ? jsonResponse(makeBootstrap())
          : jsonResponse({ error: { code: "UNAUTHORIZED", message: "未登录" } }, 401);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/login"]}>
            <ToastProvider>
              <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/" element={<div>STREAM_HOME</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.querySelector("#passcode")).toBeTruthy());
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/bootstrap");

    await setInputValue(container.querySelector<HTMLInputElement>("#passcode")!, "shiguang");
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(container.textContent).toContain("STREAM_HOME"));
  });
});
