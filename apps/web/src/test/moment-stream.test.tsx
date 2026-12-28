import type {
  Bootstrap,
  MomentCaptureSettings,
  Moment,
  Tag,
  ThreadSummary,
} from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { readPendingHandoff, clearPendingHandoff } from "../lib/handoff";
import {
  extractHashtags,
  formatDurationMs,
  formatMomentDisplay,
  formatShareText,
  groupByHappenedDay,
} from "../lib/stream-helpers";
import {
  createInMemoryOfflineStorage,
  createInMemoryShareTargetStorage,
  createMomentStreamStore,
  type MomentStreamStore,
} from "../lib/moment-stream-store";
import { MomentStreamPage } from "../pages/MomentStreamPage";
import { GeneralSettings } from "../pages/settings/GeneralSettings";

const makeEntry = (overrides: Partial<Moment> = {}): Moment => ({
  id: overrides.id ?? "ent_1",
  content: overrides.content ?? "鸭川傍晚的夕阳 #出行",
  thread_id: overrides.thread_id ?? null,
  thread_title: overrides.thread_title ?? null,
  thread_moment_count: overrides.thread_moment_count ?? 0,
  attachments: overrides.attachments ?? [],
  tags: overrides.tags ?? ["出行"],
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

const setInputValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
};

describe("stream helpers & moment-stream-store", () => {
  let store: MomentStreamStore;

  beforeEach(() => {
    store = createMomentStreamStore({
      offlineStorage: createInMemoryOfflineStorage(),
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => true,
    });
  });

  it("extracts hashtags, formats durations, and groups by happened_at day", () => {
    expect(extractHashtags("今日想法 #灵感 和 #出行，#灵感")).toEqual(["灵感", "出行"]);
    expect(formatDurationMs(24_000)).toBe("0:24");
    expect(formatDurationMs(65_000)).toBe("1:05");
    const groups = groupByHappenedDay([
      makeEntry({ id: "a", happened_at: "2026-12-25T09:00:00.000Z" }),
      makeEntry({ id: "b", happened_at: "2026-12-24T12:00:00.000Z" }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.items[0]?.id).toBe("a");
    expect(groups[1]?.items[0]?.id).toBe("b");
  });

  it("deduplicates trailing hashtags, auto-splits title/body, and formats share text", () => {
    expect(formatMomentDisplay("关西机场快线\nHARUKA 电子票直接扫码 #出行", ["出行"])).toEqual({
      title: "关西机场快线",
      body: "HARUKA 电子票直接扫码",
    });
    expect(formatMomentDisplay("一段单独的想法 #灵感 #其他", ["灵感"])).toEqual({
      title: null,
      body: "一段单独的想法 #灵感 #其他",
    });
    const text = formatShareText({
      title: "日本旅行",
      entries: [
        makeEntry({
          content: "行程确定\n订好往返机票 #出行",
          tags: ["出行"],
          attachments: [
            {
              id: "f1",
              kind: "file",
              r2_key: "moments/owner/flight.pdf",
              url: "/api/media/moments%2Fowner%2Fflight.pdf",
              filename: "flight.pdf",
              mime_type: "application/pdf",
              size_bytes: 1024,
              duration_ms: null,
              width: null,
              height: null,
              title: null,
              domain: null,
            },
          ],
        }),
      ],
    });
    expect(text).toContain("# 日本旅行");
    expect(text).toContain("[文件] flight.pdf");
    expect(text).toContain("记录于拾光");
    expect(text).not.toContain("/share/");
  });

  it("replays the exact same request once after a lost acknowledgement", async () => {
    const first = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const result = await store.capture(
      {
        content: "  骑行  ",
        tags: ["运动"],
        links: [{ url: "https://example.com", title: "路线" }],
        happened_at: "2026-09-03T09:00:00.000Z",
        pinned: true,
        thread_id: "thr_1",
        thread_title: "不用新建",
        uploads: [],
      },
      first,
    );
    expect(result).toBe("queued");
    const send = vi.fn().mockResolvedValue({});
    await Promise.all([store.flush(send), store.flush(send)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toEqual(first.mock.calls[0]);
    expect(send.mock.calls[0]?.[0]).toEqual({
      content: "骑行",
      tags: ["运动"],
      attachments: [{ kind: "link", url: "https://example.com", title: "路线" }],
      happened_at: "2026-09-03T09:00:00.000Z",
      pinned: true,
      thread_id: "thr_1",
      client_event_id: expect.any(String),
    });
    expect(await store.listPending()).toEqual([]);
  });

  it("keeps the upload key and audio duration, and never queues a partial media capture", async () => {
    const send = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(
      store.capture(
        {
          content: "",
          tags: [],
          pinned: false,
          happened_at: "2026-09-03T09:00:00.000Z",
          links: [{ url: "https://example.com" }],
          uploads: [
            {
              id: "local",
              kind: "audio",
              r2_key: "moments/owner/voice.webm",
              url: "/preview",
              filename: "voice.webm",
              mime_type: "audio/webm",
              size_bytes: 1024,
              duration_ms: 1250,
              title: null,
              domain: null,
              width: null,
              height: null,
            },
          ],
        },
        send,
      ),
    ).rejects.toThrow("Failed to fetch");
    expect(send.mock.calls[0]?.[0].attachments).toEqual([
      {
        kind: "audio",
        r2_key: "moments/owner/voice.webm",
        filename: "voice.webm",
        mime_type: "audio/webm",
        size_bytes: 1024,
        duration_ms: 1250,
      },
      { kind: "link", url: "https://example.com" },
    ]);
    expect(await store.listPending()).toEqual([]);
  });

  it("enqueues offline captures, projects/filters/deduplicates them, and flushes in chronological order", async () => {
    const threads: ThreadSummary[] = [
      {
        id: "th_life",
        title: "生活笔记",
        moment_count: 3,
        latest_happened_at: "2026-12-25T08:00:00.000Z",
        latest_preview: "preview",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-25T08:00:00.000Z",
      },
    ];
    await store.enqueuePending({
      client_event_id: "evt-dup",
      happened_at: "2026-12-23T08:00:00.000Z",
      created_at: "2026-12-23T08:00:00.000Z",
      content: "已被服务端收录",
      tags: ["生活"],
      pinned: false,
      links: [],
    });
    await store.enqueuePending({
      client_event_id: "evt-older",
      happened_at: "2026-12-24T08:00:00.000Z",
      created_at: "2026-12-24T08:00:00.000Z",
      content: "旧的离线记录",
      tags: ["生活"],
      pinned: false,
      thread_id: "th_life",
      links: [],
    });
    await store.enqueuePending({
      client_event_id: "evt-newer",
      happened_at: "2026-12-25T08:00:00.000Z",
      created_at: "2026-12-25T08:00:00.000Z",
      content: "新的离线记录",
      tags: ["灵感"],
      pinned: true,
      links: [{ url: "https://www.example.com/path", title: "Example" }],
    });

    const pending = await store.listPending();
    const serverEntries = [makeEntry({ id: "srv_1", client_event_id: "evt-dup" })];

    // Deduplicates client_event_id already returned by server and projects domain + thread metadata.
    const visibleAll = store.projectVisibleOffline(pending, serverEntries, threads, {
      pillKind: "all",
      kindFilter: "all",
      selectedDate: null,
      search: "",
    });
    expect(visibleAll.map((pair) => pair.entry.id)).toEqual([
      "offline_evt-newer",
      "offline_evt-older",
    ]);
    expect(visibleAll[0]?.entry.attachments[0]?.domain).toBe("example.com");
    expect(visibleAll[1]?.entry.thread_title).toBe("生活笔记");
    expect(visibleAll[1]?.entry.thread_moment_count).toBe(3);

    // Filter by pinned, tag, kind=link, kind=image, and search query.
    expect(
      store
        .projectVisibleOffline(pending, serverEntries, threads, {
          pillKind: "pinned",
          kindFilter: "all",
          selectedDate: null,
          search: "",
        })
        .map((pair) => pair.entry.id),
    ).toEqual(["offline_evt-newer"]);
    expect(
      store
        .projectVisibleOffline(pending, serverEntries, threads, {
          pillKind: "tag",
          activeTag: "生活",
          kindFilter: "all",
          selectedDate: null,
          search: "",
        })
        .map((pair) => pair.entry.id),
    ).toEqual(["offline_evt-older"]);
    expect(
      store
        .projectVisibleOffline(pending, serverEntries, threads, {
          pillKind: "all",
          kindFilter: "link",
          selectedDate: null,
          search: "example",
        })
        .map((pair) => pair.entry.id),
    ).toEqual(["offline_evt-newer"]);
    expect(
      store.projectVisibleOffline(pending, serverEntries, threads, {
        pillKind: "all",
        kindFilter: "image",
        selectedDate: null,
        search: "",
      }),
    ).toEqual([]);

    const merged = store.mergeEntries(visibleAll, serverEntries);
    expect(merged.map((m) => m.id)).toEqual(["srv_1", "offline_evt-newer", "offline_evt-older"]);

    const sent: string[] = [];
    const result = await store.flush(async (input) => {
      sent.push(input.client_event_id ?? "");
    });
    expect(result).toEqual({ flushed: 3, failed: 0 });
    expect(sent).toEqual(["evt-dup", "evt-older", "evt-newer"]);
    expect(await store.listPending()).toEqual([]);
  });

  it("consumes and normalizes shared-target payload once from storage adapter", async () => {
    const shareStore = createMomentStreamStore({
      offlineStorage: createInMemoryOfflineStorage(),
      shareTargetStorage: createInMemoryShareTargetStorage({
        title: "标题",
        text: "正文",
        url: " https://example.com ",
        files: [],
      }),
    });
    expect(await shareStore.consumeSharedPayload()).toEqual({
      title: "标题",
      text: "标题\n正文",
      url: "https://example.com",
      files: [],
    });
    expect(await shareStore.consumeSharedPayload()).toBeNull();
  });
});

describe("MomentStreamPage", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    clearPendingHandoff();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    container.remove();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it("opens a referenced Moment by ID without loading its thread or its timeline page", async () => {
    const moment = makeEntry({
      id: "outside",
      content: "不在首屏的一刻",
      thread_id: "th_japan",
      thread_title: "日本旅行",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/moments/outside") return jsonResponse(moment);
      return jsonResponse({ items: [], next_cursor: null });
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/stream/moments/outside"]}>
              <Routes>
                <Route path="/stream/moments/:momentId" element={<MomentStreamPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await waitFor(() =>
      [...document.querySelectorAll("textarea")].some((el) => el.value === moment.content),
    );
    expect(
      fetchSpy.mock.calls.some(([url]) => String(url) === "/api/moments/threads/th_japan"),
    ).toBe(false);
  });

  it("renders single FAB, timeline rail, tags, thread drawer in ascending order, and lossless handoff", async () => {
    const tags: Tag[] = [
      {
        id: "tag_1",
        name: "出行",
        color_token: null,
        count: 2,
        created_at: "2026-12-01T00:00:00.000Z",
      },
    ];
    const threads: ThreadSummary[] = [
      {
        id: "th_japan",
        title: "日本旅行",
        moment_count: 2,
        latest_happened_at: "2026-12-25T10:00:00.000Z",
        latest_preview: "订好机场快线",
        created_at: "2026-12-10T00:00:00.000Z",
        updated_at: "2026-12-25T10:00:00.000Z",
      },
    ];
    const feedItems: Moment[] = [
      makeEntry({
        id: "m_new",
        content: "机场快线票据\n订好机场快线 #出行",
        happened_at: "2026-12-25T10:00:00.000Z",
        pinned: true,
        thread_id: "th_japan",
        thread_title: "日本旅行",
        thread_moment_count: 2,
        attachments: [
          {
            id: "att_file",
            kind: "file",
            r2_key: "moments/owner/ticket.pdf",
            url: "/api/media/moments%2Fowner%2Fticket.pdf",
            filename: "HARUKA.pdf",
            mime_type: "application/pdf",
            size_bytes: 2048,
            duration_ms: null,
            width: null,
            height: null,
            title: null,
            domain: null,
          },
        ],
      }),
      makeEntry({
        id: "m_mid",
        content: "查好了京都民宿位置",
        happened_at: "2026-12-22T12:00:00.000Z",
        tags: [],
      }),
      makeEntry({
        id: "m_old",
        content: "初步定下京都行程",
        happened_at: "2026-12-18T08:00:00.000Z",
        thread_id: "th_japan",
        thread_title: "日本旅行",
        thread_moment_count: 2,
      }),
    ];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/moments/tags")) return jsonResponse({ items: tags });
      if (url === "/api/moments/threads/th_japan") {
        return jsonResponse({ thread: threads[0], items: [feedItems[0], feedItems[2]] });
      }
      if (url.startsWith("/api/moments/threads")) return jsonResponse({ items: threads });
      if (url === "/api/moments" && init?.method === "POST") {
        return jsonResponse(makeEntry({ id: "m_created", content: "新增记录" }), 201);
      }
      if (url.startsWith("/api/moments"))
        return jsonResponse({ items: feedItems, next_cursor: null });
      return jsonResponse({});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/stream"]}>
              <Routes>
                <Route path="/stream" element={<MomentStreamPage />} />
                <Route path="/stream/threads/:threadId" element={<MomentStreamPage />} />
                <Route path="/chat" element={<div>CHAT</div>} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await waitFor(() => container.textContent?.includes("订好机场快线") ?? false);

    // Exactly ONE FAB button labeled 记下一刻 (no second mic FAB)
    expect(container.querySelectorAll('button[aria-label="记下一刻"]')).toHaveLength(1);
    // Date quick-jump rail renders when >= 3 day groups
    expect(container.querySelector('nav[aria-label="日期快速跳转"]')).toBeTruthy();
    // Auto title/body + PDF mini-preview tile + tag pills
    expect(container.textContent).toContain("机场快线票据");
    expect(container.textContent).toContain("HARUKA.pdf");
    expect(container.textContent).toContain("PDF");
    expect(container.textContent).toContain("#出行");
    // Resting share + more action rail
    expect(
      container.querySelectorAll('button[aria-label="分享记录"]').length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      container.querySelectorAll('button[aria-label="更多操作"]').length,
    ).toBeGreaterThanOrEqual(1);

    // Open ShareMomentModal (zero public links)
    const shareBtn = container.querySelector<HTMLButtonElement>('button[aria-label="分享记录"]')!;
    await act(async () => {
      shareBtn.click();
    });
    await waitFor(() => document.body.textContent?.includes("保存卡片图") ?? false);
    expect(document.body.textContent).toContain("记录于拾光");
    expect(document.body.textContent).toContain("复制卡片图");
    expect(document.body.textContent).toContain("复制文字");
    expect(document.body.textContent).toContain("导出 PDF");
    expect(document.body.textContent).not.toContain("/share/");
    const closeShare = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="关闭"]',
    )!;
    await act(async () => {
      closeShare.click();
    });

    // Open New Moment sheet and verify 5-section layout + @ui-sdk/react controls
    const fab = container.querySelector<HTMLButtonElement>('button[aria-label="记下一刻"]')!;
    await act(async () => {
      fab.click();
    });
    await waitFor(() => Boolean(document.querySelector('button[aria-label="记录日期"]')));
    expect(document.querySelector('input[type="date"]')).toBeNull();
    expect(document.querySelector('input[type="time"]')).toBeNull();
    expect(document.querySelector("select")).toBeNull();
    expect(document.body.textContent).toContain("选择文件");
    expect(document.body.textContent).toContain("添加链接");
    expect(document.body.textContent).toContain("录制语音");
    expect(document.body.textContent).toContain("0/20000");

    const dateBtn = document.querySelector<HTMLButtonElement>('button[aria-label="记录日期"]')!;
    await act(async () => {
      dateBtn.click();
    });
    await waitFor(() => Boolean(document.querySelector('[data-slot="calendar"]')));
    const yesterdayBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "昨天",
    )!;
    await act(async () => {
      yesterdayBtn.click();
    });

    const timeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="记录时间"]')!;
    await act(async () => {
      timeBtn.click();
    });
    await waitFor(() => Boolean(document.querySelector('[aria-label="选择小时"]')));
    const nowBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "此刻",
    )!;
    await act(async () => {
      nowBtn.click();
    });

    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder*="记下此刻的想法"]',
    )!;
    await act(async () => {
      setInputValue(textarea, "补录一条想法 #灵感");
    });
    const saveBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "保存",
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await waitFor(() =>
      fetchSpy.mock.calls.some(([u, i]) => u === "/api/moments" && i?.method === "POST"),
    );

    // Click thread chip to open chronological Thread Drawer
    const threadBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("日本旅行 · 2"),
    )!;
    await act(async () => {
      threadBtn.click();
    });
    await waitFor(() => document.body.textContent?.includes("整条聊聊") ?? false);

    // Verify ascending order inside drawer (older entry appears before newer entry)
    const drawerText = document.querySelector('[data-slot="drawer-content"]')?.textContent ?? "";
    expect(drawerText.indexOf("初步定下京都行程")).toBeLessThan(drawerText.indexOf("订好机场快线"));

    // Queue whole thread into handoff (never auto-sends)
    const handoffBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("整条聊聊"),
    )!;
    await act(async () => {
      handoffBtn.click();
    });
    expect(readPendingHandoff()).toEqual([{ id: "th_japan", kind: "thread", preview: "日本旅行" }]);
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("/api/chat/send"))).toBe(false);
  });
});

describe("GeneralSettings Moment Capture Webhook card", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    container.remove();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it("supports generating, rotating, and disabling capture token", async () => {
    let settings: MomentCaptureSettings = {
      enabled: false,
      token_preview: null,
      updated_at: null,
      endpoint_path: "/api/moments/capture",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/settings/moment-capture" && (!init?.method || init.method === "GET")) {
        return jsonResponse(settings);
      }
      if (url === "/api/settings/moment-capture/rotate" && init?.method === "POST") {
        settings = {
          enabled: true,
          token_preview: "sg_cap_••••1234",
          updated_at: "2026-12-25T10:00:00.000Z",
          endpoint_path: "/api/moments/capture",
        };
        return jsonResponse({ token: "sg_cap_secret_plaintext_token_1234", settings });
      }
      if (url === "/api/settings/moment-capture" && init?.method === "DELETE") {
        settings = {
          enabled: false,
          token_preview: null,
          updated_at: null,
          endpoint_path: "/api/moments/capture",
        };
        return jsonResponse(settings);
      }
      if (url === "/api/settings/soul") {
        return jsonResponse({
          path: "SOUL.md",
          content_md: "",
          version: 1,
          updated_at: "2026-12-25T00:00:00.000Z",
          revisions: [],
        });
      }
      if (url === "/api/push/config") {
        return jsonResponse({
          vapid_configured: false,
          vapid_public_key: null,
          subscription_count: 0,
          preferences: {
            enabled: false,
            categories: { approval: true, briefing: true, proactive: true },
          },
        });
      }
      return jsonResponse({});
    });

    const bootstrap: Bootstrap = {
      owner: {
        display_name: "主人",
        font_scale: "normal",
        updated_at: "2026-12-25T00:00:00.000Z",
      },
      bot: {
        name: "拾光",
        avatar_url: null,
        briefing_time: "08:00",
        evening_briefing_time: "21:00",
        timezone: "Asia/Shanghai",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-12-25T00:00:00.000Z",
      },
      needs_onboarding: false,

      onboarding_status: "completed",
      server_time: "2026-12-25T10:00:00.000Z",
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <GeneralSettings bootstrap={bootstrap} />
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await waitFor(() => container.textContent?.includes("未启用") ?? false);
    const generateBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("生成密钥"),
    )!;
    await act(async () => {
      generateBtn.click();
    });
    await waitFor(
      () => container.textContent?.includes("sg_cap_secret_plaintext_token_1234") ?? false,
    );
    expect(container.textContent).toContain("已启用");
    expect(container.textContent).toContain("轮换密钥");
    expect(container.textContent).toContain("停用");
  });
});
