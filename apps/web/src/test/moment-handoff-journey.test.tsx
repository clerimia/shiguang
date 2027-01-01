import type { Moment } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { clearPendingHandoff, readPendingHandoff } from "../lib/handoff";
import {
  createInMemoryOfflineStorage,
  createInMemoryShareTargetStorage,
  createMomentStreamStore,
  momentStreamStore,
} from "../lib/moment-stream-store";
import { ChatPane } from "../pages/ChatPage";
import { MomentStreamPage } from "../pages/MomentStreamPage";

vi.mock("../lib/auth", () => ({
  useBootstrap: () => ({
    owner: { display_name: "旅人" },
    bot: { name: "拾光", avatar: "fox" },
    onboarding_status: "completed",
    needs_onboarding: false,
    auth_mode: "passcode",
    public_share_enabled: false,
    model_status: { provider: "mock", configured: true, state: "ready" },
  }),
}));

vi.mock("../lib/realtime", () => ({
  useRealtime: () => ({ status: "open" }),
}));

vi.mock("../lib/shell-actions", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/shell-actions");
  return {
    ...actual,
    useShellActions: () => ({
      openSettings: vi.fn(),
      openPanel: vi.fn(),
      openTasks: vi.fn(),
    }),
  };
});

const makeMoment = (overrides: Partial<Moment> = {}): Moment => ({
  id: overrides.id ?? "mom_p301_1",
  content: overrides.content ?? "移动端引用测试记录 #日常",
  thread_id: overrides.thread_id ?? null,
  thread_title: overrides.thread_title ?? null,
  thread_moment_count: overrides.thread_moment_count ?? 0,
  attachments: overrides.attachments ?? [],
  tags: overrides.tags ?? ["日常"],
  pinned: overrides.pinned ?? false,
  happened_at: overrides.happened_at ?? "2026-12-25T10:30:00.000Z",
  client_event_id: overrides.client_event_id ?? null,
  created_at: overrides.created_at ?? "2026-12-25T10:30:00.000Z",
  updated_at: overrides.updated_at ?? "2026-12-25T10:30:00.000Z",
});

const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
  throw new Error("Timed out waiting for condition");
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("P3-01 pilot gap regressions (TST-04)", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    clearPendingHandoff();
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      writable: true,
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(async () => {
    clearPendingHandoff();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it("completes mobile <960px handoff to /chat, removes chip, returns to /stream with moment untouched and zero /api/chat/send", async () => {
    const sample = makeMoment();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/moments?"))
        return jsonResponse({ items: [sample], next_cursor: null });
      if (url === "/api/moments/threads") return jsonResponse({ items: [] });
      if (url === "/api/moments/tags") return jsonResponse({ items: [] });
      if (url.startsWith("/api/chat/history")) {
        return jsonResponse({ messages: [], user_messages: [], next_cursor: null });
      }
      if (url === "/api/chat/send")
        throw new Error(`Unexpected chat send: ${String(init?.method)}`);
      return jsonResponse({});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/stream"]}>
              <nav>
                <Link to="/stream">返回拾光</Link>
              </nav>
              <Routes>
                <Route path="/stream" element={<MomentStreamPage />} />
                <Route path="/chat" element={<ChatPane />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await waitFor(() => container.textContent?.includes("移动端引用测试记录") ?? false);

    // 1. Trigger handoff on mobile (<960px) -> auto-navigates to /chat and renders removable chip.
    const handoffBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="和拾光聊聊"]',
    );
    expect(handoffBtn).not.toBeNull();
    await act(async () => {
      handoffBtn!.click();
    });

    await waitFor(() => Boolean(container.querySelector('button[aria-label^="移除引用："]')));
    expect(readPendingHandoff()).toHaveLength(1);
    expect(readPendingHandoff()[0]?.id).toBe(sample.id);

    // 2. Remove handoff chip in ChatPane.
    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="移除引用："]',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(readPendingHandoff()).toEqual([]);
    expect(container.querySelector('button[aria-label^="移除引用："]')).toBeNull();

    // 3. Return to /stream -> original Moment intact, zero mutations or /api/chat/send.
    const backLink = [...container.querySelectorAll("a")].find(
      (link) => link.textContent?.trim() === "返回拾光",
    )!;
    await act(async () => {
      backLink.click();
    });
    await waitFor(() => container.textContent?.includes("移动端引用测试记录") ?? false);

    const calledUrls = fetchSpy.mock.calls.map(([input, init]) => ({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      method: init?.method ?? "GET",
    }));
    expect(calledUrls.some((call) => call.url.includes("/api/chat/send"))).toBe(false);
    expect(
      calledUrls.some((call) => call.url.startsWith("/api/moments") && call.method !== "GET"),
    ).toBe(false);
  });

  it("shows upload error toast and refuses text-only offline downgrade when image upload fails", async () => {
    const offlineStorage = createInMemoryOfflineStorage();
    const store = createMomentStreamStore({
      offlineStorage,
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => false,
    });
    await expect(
      store.capture(
        {
          content: "带图记录不得降级",
          tags: [],
          pinned: false,
          happened_at: "2026-12-25T10:30:00.000Z",
          links: [],
          uploads: [
            {
              id: "local_img",
              kind: "image",
              r2_key: "moments/owner/offline.png",
              url: "/preview",
              filename: "offline.png",
              mime_type: "image/png",
              size_bytes: 9,
              duration_ms: null,
              width: null,
              height: null,
              title: null,
              domain: null,
            },
          ],
        },
        vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
      ),
    ).rejects.toThrow();
    expect(await offlineStorage.list()).toEqual([]);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/moments?")) return jsonResponse({ items: [], next_cursor: null });
      if (url === "/api/moments/threads") return jsonResponse({ items: [] });
      if (url === "/api/moments/tags") return jsonResponse({ items: [] });
      if (url === "/api/moments/media") throw new TypeError("Failed to fetch");
      return jsonResponse({});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/stream"]}>
              <Routes>
                <Route path="/stream" element={<MomentStreamPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    const fab = container.querySelector<HTMLButtonElement>('button[aria-label="记下一刻"]')!;
    await act(async () => {
      fab.click();
    });
    await waitFor(() => Boolean(document.querySelector('input[type="file"][accept*="image/png"]')));

    const fileInput = document.querySelector<HTMLInputElement>(
      'input[type="file"][accept*="image/png"]',
    )!;
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "offline.png", {
      type: "image/png",
    });
    Object.defineProperty(fileInput, "files", { value: [pngFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await waitFor(() => document.body.textContent?.includes("Failed to fetch") ?? false);
    expect(
      fetchSpy.mock.calls.some(([input, init]) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return url === "/api/moments" && init?.method === "POST";
      }),
    ).toBe(false);
  });

  it("opens pre-filled draft on /stream?shared=1 with shared text, URL domain, and local PNG upload", async () => {
    // Verify MomentStreamPage consumes ?shared=1 payload and opens pre-filled NewMomentSheet.
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2])], "shared.png", {
      type: "image/png",
    });
    const consumeSpy = vi.spyOn(momentStreamStore, "consumeSharedPayload").mockResolvedValue({
      title: "分享标题",
      text: "来自分享的笔记",
      url: "https://example.com/shared",
      files: [pngFile],
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/moments?")) return jsonResponse({ items: [], next_cursor: null });
      if (url === "/api/moments/threads") return jsonResponse({ items: [] });
      if (url === "/api/moments/tags") return jsonResponse({ items: [] });
      if (url === "/api/moments/media") {
        return jsonResponse(
          {
            kind: "image",
            r2_key: "moments/owner/shared.png",
            url: "/api/media/moments%2Fowner%2Fshared.png",
            filename: "shared.png",
            mime_type: "image/png",
            size_bytes: 5,
          },
          201,
        );
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/stream?shared=1"]}>
              <Routes>
                <Route path="/stream" element={<MomentStreamPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await waitFor(() => Boolean(document.querySelector('textarea[placeholder*="记下此刻的想法"]')));
    expect(consumeSpy).toHaveBeenCalledTimes(1);
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder*="记下此刻的想法"]',
    )!;
    expect(textarea.value).toBe("来自分享的笔记");
    expect(document.body.textContent).toContain("example.com");
    await waitFor(() =>
      fetchSpy.mock.calls.some(([input, init]) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return url === "/api/moments/media" && init?.method === "POST";
      }),
    );
  });
});
