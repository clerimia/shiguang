import type { Approval, AuthConfig, Bootstrap } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { safeNextPath } from "../lib/auth";
import { ApprovalPage } from "../pages/ApprovalPage";
import { LoginPage } from "../pages/LoginPage";

const nowIso = "2026-12-28T10:00:00.000Z";
const laterIso = "2026-12-30T10:00:00.000Z";

const makeBootstrap = (): Bootstrap => ({
  owner: { display_name: "小明", font_scale: "normal", updated_at: nowIso },
  bot: {
    name: "拾光",
    avatar_url: null,
    briefing_time: "07:30",
    evening_briefing_time: "21:00",
    timezone: "Asia/Shanghai",
    created_at: nowIso,
    updated_at: nowIso,
  },
  needs_onboarding: false,
  onboarding_status: "completed",
  server_time: nowIso,
});

const makeApproval = (status: Approval["status"]): Approval => ({
  id: "apr_feishu_1",
  session_id: "task_1",
  task_id: "task_1",
  run_id: "run_1",
  tool_name: "machine.exec",
  tool_call_id: "call_1",
  action_summary: "清理临时目录",
  risk_level: "high",
  payload: { command: "rm -rf /tmp/demo" },
  editable_fields: [{ key: "command", label: "命令", type: "text", value: "rm -rf /tmp/demo" }],
  edited_params: null,
  execution_result: null,
  status,
  expires_at: laterIso,
  created_at: nowIso,
  resolved_at: status === "pending" ? null : nowIso,
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const LocationDisplay = () => {
  const location = useLocation();
  return <div data-testid="loc">{`${location.pathname}${location.search}`}</div>;
};

describe("Approval deep-link & auth return flow", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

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

  it("validates same-origin return paths safely and blocks open redirects", () => {
    expect(safeNextPath("/approvals/apr_123")).toBe("/approvals/apr_123");
    expect(safeNextPath("/approvals/apr_123?from=feishu")).toBe("/approvals/apr_123?from=feishu");
    expect(safeNextPath("https://evil.example/steal")).toBe("/");
    expect(safeNextPath("//evil.example/steal")).toBe("/");
    expect(safeNextPath("javascript:alert(1)")).toBe("/");
    expect(safeNextPath("/login")).toBe("/");
    expect(safeNextPath(null)).toBe("/");
  });

  it("redirects back to original approval after login without touching chat history", async () => {
    let authed = false;
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        const path = String(url);
        requestedUrls.push(path);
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
        if (path === "/api/approvals/apr_feishu_1") {
          return jsonResponse({ approval: makeApproval("pending") });
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/login?next=%2Fapprovals%2Fapr_feishu_1"]}>
            <ToastProvider>
              <LocationDisplay />
              <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/approvals/:approvalId" element={<ApprovalPage />} />
                <Route path="/" element={<div>HOME</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.querySelector("#passcode")).toBeTruthy());
    const input = container.querySelector<HTMLInputElement>("#passcode")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      input,
      "shiguang",
    );
    await act(async () => {
      input.dispatchEvent(new Event("input", { bubbles: true }));
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => expect(container.textContent).toContain("清理临时目录"));
    expect(container.querySelector("[data-testid='loc']")?.textContent).toBe(
      "/approvals/apr_feishu_1",
    );
    expect(requestedUrls.some((u) => u.includes("/api/chat/history"))).toBe(false);
  });

  it("renders explicit pending, approved, rejected, expired, and missing approval states", async () => {
    let current: Approval | null = makeApproval("pending");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        const path = String(url);
        if (path === "/api/approvals/apr_feishu_1" && (!init?.method || init.method === "GET")) {
          return current
            ? jsonResponse({ approval: current })
            : jsonResponse({ error: { code: "NOT_FOUND", message: "审批不存在" } }, 404);
        }
        if (path === "/api/approvals/apr_feishu_1/resolve" && init?.method === "POST") {
          current = makeApproval("approved");
          return jsonResponse({ accepted: true, event_id: "apr_feishu_1", session_id: "task_1" });
        }
        return jsonResponse({}, 404);
      }),
    );

    const renderPage = async (approval: Approval | null) => {
      current = approval;
      queryClient.clear();
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={["/approvals/apr_feishu_1"]}>
              <ToastProvider>
                <Routes>
                  <Route path="/approvals/:approvalId" element={<ApprovalPage />} />
                </Routes>
              </ToastProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    };

    // Pending -> allows resolving
    await renderPage(makeApproval("pending"));
    await vi.waitFor(() => expect(container.textContent).toContain("允许"));
    const allowBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("允许"),
    )!;
    await act(async () => allowBtn.click());
    await vi.waitFor(() => expect(container.textContent).toContain("已允许"));

    // Resolved (rejected) -> read-only
    await renderPage(makeApproval("rejected"));
    await vi.waitFor(() => expect(container.textContent).toContain("已拒绝"));
    expect(
      [...container.querySelectorAll("button")].some((b) => b.textContent?.includes("允许")),
    ).toBe(false);

    // Expired -> read-only
    await renderPage(makeApproval("expired"));
    await vi.waitFor(() => expect(container.textContent).toContain("已过期"));
    expect(
      [...container.querySelectorAll("button")].some((b) => b.textContent?.includes("允许")),
    ).toBe(false);

    // Missing -> explicit not found
    await renderPage(null);
    await vi.waitFor(() => expect(container.textContent).toContain("审批不存在"));
  });
});
