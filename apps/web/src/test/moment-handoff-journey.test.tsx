import type { Moment } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { clearPendingHandoff, readPendingHandoff } from "@/features/chat/handoff";
import {
  createInMemoryOfflineStorage,
  createInMemoryShareTargetStorage,
  createMomentStreamStore,
  momentStreamStore,
} from "../lib/moment-stream-store";
import { ChatPane } from "@/features/chat";
import { MomentStreamPage } from "@/features/moment-stream";

vi.mock("../lib/auth", () => ({
  useBootstrap: () => ({
    data: {
      owner: { display_name: "旅人" },
      bot: { name: "拾光", avatar_url: null },
      onboarding_status: "completed",
      needs_onboarding: false,
    },
  }),
}));

vi.mock("../lib/realtime", () => ({
  useRealtime: () => ({ status: "online" as const }),
}));

vi.mock("../lib/shell-actions", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/shell-actions");
  return {
    ...actual,
    useShellActions: () => ({
      openSettings: vi.fn(),
      openProfile: vi.fn(),
      openRightPanel: vi.fn(),
      panelCollapsed: false,
      setPanelCollapsed: vi.fn(),
      isDesktop: false,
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

const requestUrl = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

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

const LocationProbe = () => {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
};

describe("P3-01 pilot gap regressions (TST-04)", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;
  let originalScrollTo: PropertyDescriptor | undefined;
  let originalMatchMedia: PropertyDescriptor | undefined;

  beforeEach(() => {
    clearPendingHandoff();
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      writable: true,
      configurable: true,
      value: vi.fn(),
    });
    originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("min-width: 960px") ? false : true,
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
    notifyManager.setNotifyFunction((fn) => fn());
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    if (originalScrollTo) {
      Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    }
    if (originalMatchMedia) {
      Object.defineProperty(window, "matchMedia", originalMatchMedia);
    } else {
      Reflect.deleteProperty(window, "matchMedia");
    }
    vi.restoreAllMocks();
  });

  it("completes mobile <960px handoff to /chat, removes chip, returns to /stream with moment untouched and zero /api/chat/send", async () => {
    const sample = makeMoment();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (url.startsWith("/api/moments?")) {
        return jsonResponse({ items: [sample], next_cursor: null });
      }
      if (url === "/api/moments/threads") return jsonResponse({ items: [] });
      if (url === "/api/moments/tags") return jsonResponse({ items: [] });
      if (url.startsWith("/api/chat/history")) {
        return jsonResponse({ messages: [], user_messages: [], next_cursor: null });
      }
      if (url === "/api/chat/send") {
        throw new Error(`Unexpected chat send: ${String(init?.method)}`);
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/stream"]}>
              <LocationProbe />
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

    const currentPath = () =>
      container.querySelector('[data-testid="location"]')?.textContent ?? "";
    await waitFor(() => container.textContent?.includes("移动端引用测试记录") ?? false);
    expect(currentPath()).toBe("/stream");

    // 移动端 (<960px) 触发带入后应自动跳至 /chat 并展示可移除胶囊
    const handoffBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="和拾光聊聊"]',
    );
    expect(handoffBtn).not.toBeNull();
    await act(async () => {
      handoffBtn!.click();
    });

    await waitFor(() => currentPath() === "/chat");
    await waitFor(() => Boolean(container.querySelector('button[aria-label^="移除引用："]')));
    expect(readPendingHandoff()).toHaveLength(1);
    expect(readPendingHandoff()[0]?.id).toBe(sample.id);

    // 移除胶囊仅清理草稿，不触发发送
    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="移除引用："]',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(readPendingHandoff()).toEqual([]);
    expect(container.querySelector('button[aria-label^="移除引用："]')).toBeNull();

    // 返回 /stream 后原记录保持原样且未标记“已移交”
    const backLink = [...container.querySelectorAll("a")].find(
      (link) => link.textContent?.trim() === "返回拾光",
    )!;
    await act(async () => {
      backLink.click();
    });
    await waitFor(() => currentPath() === "/stream");
    await waitFor(() => container.textContent?.includes("移动端引用测试记录") ?? false);
    expect(container.textContent).not.toContain("已移交");

    const calledUrls = fetchSpy.mock.calls.map(([input, init]) => ({
      url: requestUrl(input),
      method: init?.method ?? "GET",
    }));
    expect(calledUrls.some((call) => call.url.includes("/api/chat/send"))).toBe(false);
    expect(
      calledUrls.some((call) => call.url.startsWith("/api/moments") && call.method !== "GET"),
    ).toBe(false);
  });

  it("shows upload error toast and refuses text-only offline downgrade for image and audio uploads", async () => {
    const offlineStorage = createInMemoryOfflineStorage();
    const store = createMomentStreamStore({
      offlineStorage,
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => false,
    });
    for (const attachment of [
      {
        id: "local_img",
        kind: "image" as const,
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
      {
        id: "local_audio",
        kind: "audio" as const,
        r2_key: "moments/owner/offline.webm",
        url: "/preview",
        filename: "offline.webm",
        mime_type: "audio/webm",
        size_bytes: 128,
        duration_ms: 1500,
        width: null,
        height: null,
        title: null,
        domain: null,
      },
    ]) {
      await expect(
        store.capture(
          {
            content: "带媒体记录不得降级",
            tags: [],
            pinned: false,
            happened_at: "2026-12-25T10:30:00.000Z",
            links: [],
            uploads: [attachment],
          },
          vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
        ),
      ).rejects.toThrow("Failed to fetch");
    }
    expect(await offlineStorage.list()).toEqual([]);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = requestUrl(input);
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

    await waitFor(() => {
      const region = document.querySelector('[aria-label="通知"]');
      return region?.textContent?.includes("Failed to fetch") ?? false;
    });
    // 上传失败后不应挂上附件，且纯空表单“保存”仍保持禁用
    expect(document.querySelector('button[aria-label*="移除"]')).toBeNull();
    const saveBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "保存",
    );
    expect(saveBtn?.disabled).toBe(true);
    expect(
      fetchSpy.mock.calls.some(([input, init]) => {
        const url = requestUrl(input);
        return url === "/api/moments" && init?.method === "POST";
      }),
    ).toBe(false);
  });

  it("opens pre-filled draft on /stream?shared=1 with normalized title/text, URL domain, and local PNG upload", async () => {
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2])], "shared.png", {
      type: "image/png",
    });
    // 按真实 normalizeSharedPayload 输出传入（title + "\n" + text）
    const consumeSpy = vi.spyOn(momentStreamStore, "consumeSharedPayload").mockResolvedValue({
      title: "分享标题",
      text: "分享标题\n来自分享的笔记",
      url: "https://example.com/shared",
      files: [pngFile],
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = requestUrl(input);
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
              <LocationProbe />
              <Routes>
                <Route path="/stream" element={<MomentStreamPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await waitFor(() => Boolean(document.querySelector('textarea[placeholder*="记下此刻的想法"]')));
    await waitFor(
      () => container.querySelector('[data-testid="location"]')?.textContent === "/stream",
    );
    expect(consumeSpy).toHaveBeenCalledTimes(1);
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder*="记下此刻的想法"]',
    )!;
    expect(textarea.value).toBe("分享标题\n来自分享的笔记");
    expect(document.body.textContent).toContain("example.com");
    await waitFor(() =>
      fetchSpy.mock.calls.some(([input, init]) => {
        const url = requestUrl(input);
        if (url !== "/api/moments/media" || init?.method !== "POST") return false;
        const body = init.body;
        return body instanceof FormData && (body.get("file") as File | null)?.name === "shared.png";
      }),
    );
    expect(
      fetchSpy.mock.calls.some(([input, init]) => {
        return requestUrl(input) === "/api/moments" && init?.method === "POST";
      }),
    ).toBe(false);
  });
});
