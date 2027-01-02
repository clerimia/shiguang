import type { ArtifactDetail, Moment } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast as sdkToast } from "@ui-sdk/react/toast";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import {
  clearPendingHandoff,
  readPendingHandoff,
  subscribePendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "@/features/chat/handoff";
import { loadArtifactDetail } from "@/features/artifacts";
import { MomentStreamPage } from "@/features/moment-stream";

const now = "2026-12-25T10:30:00.000Z";

const currentRevision = {
  id: "rev_2",
  artifact_id: "web_1",
  version: 2,
  title: "版本报告 v2",
  type: "document" as const,
  language: null,
  summary: "",
  base_version: 1,
  mime_type: "text/plain",
  content_text: "v2 body",
  r2_key: null,
  download_url: null,
  size_bytes: 12,
  sha256: null,
  change_note: "v2",
  task_id: null,
  run_id: null,
  source_machine_id: null,
  source_machine_path: null,
  created_at: now,
};
const { content_text: _unusedContentText, ...latestRevisionSummary } = currentRevision;

const makeArtifactDetail = (): ArtifactDetail => ({
  artifact: {
    id: "web_1",
    title: "版本报告 v2",
    type: "document",
    mime_type: "text/plain",
    language: null,
    current_version: 2,
    size_bytes: 12,
    summary: "",
    task_id: null,
    run_id: null,
    source_machine_path: null,
    created_at: now,
    updated_at: now,
  },
  current_revision: currentRevision,
  revisions: [
    latestRevisionSummary,
    {
      id: "rev_1",
      artifact_id: "web_1",
      version: 1,
      title: "版本报告 v1",
      type: "document",
      language: null,
      summary: "",
      base_version: null,
      mime_type: "text/plain",
      r2_key: null,
      download_url: null,
      size_bytes: 12,
      sha256: null,
      change_note: "v1",
      task_id: null,
      run_id: null,
      source_machine_id: null,
      source_machine_path: null,
      created_at: now,
    },
  ],
});

const makeMoment = (id: string, content: string): Moment => ({
  id,
  content,
  thread_id: null,
  thread_title: null,
  thread_moment_count: 0,
  attachments: [],
  tags: [],
  pinned: false,
  happened_at: now,
  client_event_id: null,
  created_at: now,
  updated_at: now,
});

const makeSeedItems = (count: number, prefix = "seed"): PendingHandoffItem[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}_${index}`,
    kind: "moment" as const,
    preview: `${prefix} ${index}`,
  }));

const requestUrl = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const { ArtifactDetailPage } = await loadArtifactDetail();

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

const LocationProbe = () => {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
};

const mockDesktopMatchMedia = (isDesktop: boolean) => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("min-width: 960px") ? isDesktop : true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
};

describe("handoff capacity status quo (DIFF-HANDOFF-20 / HD-01 pending)", () => {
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
    mockDesktopMatchMedia(false);
  });

  afterEach(async () => {
    clearPendingHandoff();
    notifyManager.setNotifyFunction((fn) => fn());
    await act(async () => {
      sdkToast.dismiss();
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

  const mountArtifactDetail = async (initialEntry = "/artifacts/web_1?v=1") => {
    const detail = makeArtifactDetail();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url === "/api/artifacts/web_1") return jsonResponse(detail);
      if (url === "/api/artifacts/web_1/versions/1") {
        return jsonResponse({
          artifact: detail.artifact,
          revision: {
            ...detail.current_revision,
            id: "rev_1",
            version: 1,
            title: "版本报告 v1",
            content_text: "v1 body",
          },
        });
      }
      return jsonResponse({}, 404);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={[initialEntry]}>
              <LocationProbe />
              <Routes>
                <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
                <Route path="/chat" element={<div>chat-page</div>} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await waitFor(() => container.textContent?.includes("版本报告 v1") ?? false);
  };

  const mountMomentStream = async (moments: Moment[]) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.startsWith("/api/moments?")) {
        return jsonResponse({ items: moments, next_cursor: null });
      }
      if (url === "/api/moments/threads") return jsonResponse({ items: [] });
      if (url === "/api/moments/tags") return jsonResponse({ items: [] });
      return jsonResponse({});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/stream"]}>
              <LocationProbe />
              <Routes>
                <Route path="/stream" element={<MomentStreamPage />} />
                <Route path="/chat" element={<div>chat-page</div>} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    for (const item of moments) {
      await waitFor(() => container.textContent?.includes(item.content) ?? false);
    }
  };

  const requireEl = <T extends Element>(el: T | null | undefined, label: string): T => {
    if (!el) throw new Error(`Missing expected element: ${label}`);
    return el;
  };

  it("ArtifactDetailPage enqueues pinned version 1 (not current version 2) at 19/20 and navigates on mobile", async () => {
    const seed = makeSeedItems(19);
    writePendingHandoff(seed);
    await mountArtifactDetail("/artifacts/web_1?v=1");

    const quoteBtn = requireEl(
      [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("引用进对话"),
      ),
      "引用进对话 button",
    );
    await act(async () => {
      quoteBtn.click();
    });

    await waitFor(
      () => container.querySelector('[data-testid="location"]')?.textContent === "/chat",
    );
    const next = readPendingHandoff();
    expect(next).toHaveLength(20);
    expect(next.slice(0, 19)).toEqual(seed);
    expect(next[19]).toEqual({
      id: "web_1",
      kind: "artifact",
      preview: "版本报告 v1",
      version: 1,
    });
  });

  it("ArtifactDetailPage blocks overflow at 20/20 with error toast, no write, and stays on pinned version page", async () => {
    const seed = makeSeedItems(20);
    writePendingHandoff(seed);
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const onHandoff = vi.fn();
    const unsub = subscribePendingHandoff(onHandoff);

    try {
      await mountArtifactDetail("/artifacts/web_1?v=1");
      const quoteBtn = requireEl(
        [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("引用进对话"),
        ),
        "引用进对话 button",
      );
      await act(async () => {
        quoteBtn.click();
      });

      await waitFor(() => {
        const region = document.querySelector('[aria-label="通知"]');
        return region?.textContent?.includes("引用已满，请先移除部分引用") ?? false;
      });
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(onHandoff).not.toHaveBeenCalled();
      expect(readPendingHandoff()).toEqual(seed);
      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
        "/artifacts/web_1?v=1",
      );
    } finally {
      unsub();
    }
  });

  it("ArtifactDetailPage preserves duplicate-item notification at 20/20 on desktop without error toast", async () => {
    // 现状对照：重复引用已有版本时 merged 仍包含该项，桌面端保留 notifyHandoff 以聚焦输入框。
    mockDesktopMatchMedia(true);
    const existing: PendingHandoffItem = {
      id: "web_1",
      kind: "artifact",
      preview: "版本报告 v1",
      version: 1,
    };
    const seed = [existing, ...makeSeedItems(19)];
    writePendingHandoff(seed);
    const onHandoff = vi.fn();
    const errorToastSpy = vi.spyOn(sdkToast, "error");
    const unsub = subscribePendingHandoff(onHandoff);

    try {
      await mountArtifactDetail("/artifacts/web_1?v=1");
      const quoteBtn = requireEl(
        [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("引用进对话"),
        ),
        "引用进对话 button",
      );
      await act(async () => {
        quoteBtn.click();
      });

      expect(onHandoff).toHaveBeenCalledTimes(1);
      expect(errorToastSpy).not.toHaveBeenCalled();
      expect(document.querySelector('[aria-label="通知"]')?.textContent ?? "").not.toContain(
        "引用已满",
      );
      expect(readPendingHandoff()).toEqual(seed);
      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
        "/artifacts/web_1?v=1",
      );
    } finally {
      unsub();
    }
  });

  it("MomentStreamPage status quo silently truncates card handoff at 20/20 and still navigates on mobile", async () => {
    // 现状对照（DIFF-HANDOFF-20 / HD-01 待决策）：MomentStreamPage 未检查入队结果，满额时静默截断且无错误提示。
    const seed = makeSeedItems(20);
    writePendingHandoff(seed);
    const errorToastSpy = vi.spyOn(sdkToast, "error");
    await mountMomentStream([makeMoment("mom_21", "第21条一刻")]);

    const handoffBtn = requireEl(
      container.querySelector<HTMLButtonElement>('button[aria-label="和拾光聊聊"]'),
      "card handoff button",
    );
    await act(async () => {
      handoffBtn.click();
    });

    await waitFor(
      () => container.querySelector('[data-testid="location"]')?.textContent === "/chat",
    );
    expect(readPendingHandoff()).toEqual(seed);
    expect(errorToastSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-label="通知"]')?.textContent ?? "").not.toContain(
      "引用已满",
    );
  });

  it("MomentStreamPage status quo truncates 18 + 3 batch handoff to 20 and clears selection", async () => {
    mockDesktopMatchMedia(true);
    const seed = makeSeedItems(18);
    writePendingHandoff(seed);
    const errorToastSpy = vi.spyOn(sdkToast, "error");
    await mountMomentStream([
      makeMoment("mom_b1", "批量一刻1"),
      makeMoment("mom_b2", "批量一刻2"),
      makeMoment("mom_b3", "批量一刻3"),
    ]);

    const checks = [
      ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="选择这条记录"]'),
    ];
    expect(checks).toHaveLength(3);
    for (const check of checks) {
      await act(async () => {
        check.click();
      });
    }
    await waitFor(() => container.textContent?.includes("已选 3 条") ?? false);

    const batchHandoffBtn = requireEl(
      [...container.querySelectorAll("button")].find(
        (button) =>
          button.textContent?.includes("和拾光聊聊") && button.getAttribute("aria-label") === null,
      ),
      "batch handoff button",
    );
    await act(async () => {
      batchHandoffBtn.click();
    });

    const next = readPendingHandoff();
    expect(next).toHaveLength(20);
    expect(next.slice(0, 18)).toEqual(seed);
    expect(next.slice(18).map((item) => item.id)).toEqual(["mom_b1", "mom_b2"]);
    expect(container.textContent).not.toContain("已选 3 条");
    expect(errorToastSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-label="通知"]')?.textContent ?? "").not.toContain(
      "引用已满",
    );
  });

  it("MomentStreamPage status quo closes MomentDetailSheet on handoff even when queue is full at 20/20", async () => {
    mockDesktopMatchMedia(true);
    const seed = makeSeedItems(20);
    writePendingHandoff(seed);
    const errorToastSpy = vi.spyOn(sdkToast, "error");
    await mountMomentStream([makeMoment("mom_detail_21", "详情第21条")]);

    const card = requireEl(container.querySelector("article"), "moment card article");
    await act(async () => {
      card.click();
    });
    await waitFor(() => Boolean(document.querySelector('[role="dialog"]')));

    const dialogHandoffBtn = requireEl(
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) =>
        button.textContent?.includes("和拾光聊聊"),
      ),
      "detail dialog handoff button",
    );
    await act(async () => {
      dialogHandoffBtn.click();
    });

    await waitFor(() => !document.querySelector('[role="dialog"]'));
    expect(readPendingHandoff()).toEqual(seed);
    expect(errorToastSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-label="通知"]')?.textContent ?? "").not.toContain(
      "引用已满",
    );
  });
});
