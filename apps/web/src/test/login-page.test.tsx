import type { AuthConfig, Bootstrap } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { LoginPage } from "../pages/LoginPage";

const makeBootstrap = (overrides: Partial<Bootstrap["me"]> = {}): Bootstrap => {
  const now = new Date().toISOString();
  return {
    deployment_mode: "household",
    me: {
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
    },
    companion: {
      name: "拾光",
      avatar_url: null,
      focus_areas: [],
      quiet_mode: true,
      briefing_time: "07:30",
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

describe("LoginPage", () => {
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

  const renderLogin = async (initialUrl = "/login") => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialUrl]}>
            <ToastProvider>
              <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/" element={<div data-testid="home-corridor">CORRIDOR_HOME</div>} />
                <Route path="/chat" element={<div data-testid="home-chat">CHAT_HOME</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  };

  it("supports passcode login mode", async () => {
    let authed = false;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      if (path === "/api/auth/config") {
        return jsonResponse({
          auth_mode: "passcode",
          has_session_cookie: false,
          household_name: "拾光",
        } satisfies AuthConfig);
      }
      if (path === "/api/auth/login" && init?.method === "POST") {
        authed = true;
        return jsonResponse({ user: { id: "u_123456789012345678901" }, needs_onboarding: false });
      }
      if (path === "/api/bootstrap") {
        return authed
          ? jsonResponse(
              makeBootstrap({ role: "admin", ui_density: "standard", font_scale: "normal" }),
            )
          : jsonResponse({ error: { code: "UNAUTHORIZED", message: "未登录" } }, 401);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderLogin("/login");
    await vi.waitFor(() => {
      expect(container.querySelector("#passcode")).toBeTruthy();
    });

    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/bootstrap");
    const input = container.querySelector<HTMLInputElement>("#passcode")!;
    await setInputValue(input, "shiguang");
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("CORRIDOR_HOME");
    });
  });

  it("prefills ?email=, shows server 403 for uninvited emails, supports paste + 60s countdown, and routes mobile simple users to /chat", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    queryClient.setQueryData(["stale-other-member"], { leaked: true });
    const clearSpy = vi.spyOn(queryClient, "clear");

    let authed = false;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const path = String(url);
      if (path === "/api/auth/config") {
        return jsonResponse({
          auth_mode: "email_otp",
          household_name: "林家拾光",
        } satisfies AuthConfig);
      }
      if (path === "/api/auth/email/start" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { email: string };
        if (body.email === "stranger@example.test") {
          return jsonResponse(
            { error: { code: "FORBIDDEN", message: "该邮箱尚未加入家庭，请联系管理员" } },
            403,
          );
        }
        return jsonResponse({ ok: true });
      }
      if (path === "/api/auth/email/verify" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { email: string; code: string };
        expect(body).toEqual({ email: "mom@example.test", code: "654321" });
        authed = true;
        return jsonResponse({ user: { id: "u_123456789012345678901" }, needs_onboarding: false });
      }
      if (path === "/api/bootstrap") {
        return authed
          ? jsonResponse(makeBootstrap({ ui_density: "simple", font_scale: "large" }))
          : jsonResponse({ error: { code: "UNAUTHORIZED", message: "未登录" } }, 401);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderLogin("/login?email=mom@example.test");
    await vi.waitFor(() => {
      expect(container.querySelector("#login-email")).toBeTruthy();
    });
    expect(container.textContent).toContain("林家拾光");

    const emailInput = container.querySelector<HTMLInputElement>("#login-email")!;
    expect(emailInput.value).toBe("mom@example.test");

    // Uninvited email shows server 403 error message and remains on step 1
    await setInputValue(emailInput, "stranger@example.test");
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("该邮箱尚未加入家庭，请联系管理员");
    });
    expect(container.querySelector("#login-email")).toBeTruthy();

    // Valid invited email advances to step 2 with 60s resend countdown
    await setInputValue(emailInput, "mom@example.test");
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(container.querySelector("#login-otp")).toBeTruthy();
    });

    expect(container.textContent).toContain("mom@example.test");
    expect(container.textContent).toContain("更换邮箱");
    expect(container.textContent).toContain("重新发送（60s）");

    // Paste 6-digit code with separator (e.g., 654-321) into OTPInput
    const otpInput = container.querySelector<HTMLInputElement>("#login-otp")!;
    await setInputValue(otpInput, "654-321");
    expect(otpInput.value).toBe("654321");

    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("CHAT_HOME");
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(["stale-other-member"])).toBeUndefined();
  });
});
