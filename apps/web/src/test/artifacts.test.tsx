import type {
  ArtifactDetail,
  ArtifactListResponse,
  ArtifactRevision,
  ArtifactShareState,
} from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactShareDialog } from "../components/ArtifactShareDialog";
import { ArtifactWebPreview } from "../components/ArtifactWebPreview";
import { MessageView } from "../components/MessageView";
import { ToastProvider } from "../components/toast";
import { clearPendingHandoff, readPendingHandoff, writePendingHandoff } from "../lib/handoff";
import { RealtimeProvider } from "../lib/realtime";
import { ArtifactDetailPage } from "../pages/ArtifactDetailPage";
import { ArtifactsPage } from "../pages/ArtifactsPage";
import { ChatPage } from "../pages/ChatPage";

const now = "2026-12-23T06:00:00.000Z";

const makeRevision = (overrides: Partial<ArtifactRevision> = {}): ArtifactRevision => ({
  id: "rev_1",
  artifact_id: "art_csv1",
  version: 1,
  title: "延迟统计表",
  type: "data",
  mime_type: "text/csv",
  language: null,
  summary: "各节点 P95 数据",
  base_version: null,
  content_text: "region,p95_ms\ntokyo,42\nsingapore,68",
  r2_key: null,
  download_url: null,
  size_bytes: 420,
  sha256: null,
  change_note: "initial",
  task_id: null,
  run_id: null,
  source_machine_path: "/opt/shiguang-machine/workspace/latency.csv",
  created_at: now,
  ...overrides,
});

const listFixture: ArtifactListResponse = {
  items: [
    {
      id: "art_doc1",
      title: "Q4 复盘报告",
      type: "document",
      mime_type: "text/markdown",
      language: null,
      current_version: 2,
      size_bytes: 1240,
      summary: "核心产出与下季度计划",
      task_id: "task_1",
      run_id: "run_1",
      source_machine_path: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: "art_csv1",
      title: "延迟统计表",
      type: "data",
      mime_type: "text/csv",
      language: null,
      current_version: 1,
      size_bytes: 420,
      summary: "各节点 P95 数据",
      task_id: null,
      run_id: null,
      source_machine_path: "/opt/shiguang-machine/workspace/latency.csv",
      created_at: now,
      updated_at: now,
    },
  ],
  next_cursor: null,
};

const detailFixture: ArtifactDetail = {
  artifact: listFixture.items[1]!,
  current_revision: makeRevision(),
  revisions: [
    {
      id: "rev_1",
      artifact_id: "art_csv1",
      version: 1,
      title: "延迟统计表",
      type: "data",
      mime_type: "text/csv",
      language: null,
      summary: "各节点 P95 数据",
      base_version: null,
      r2_key: null,
      download_url: null,
      size_bytes: 420,
      sha256: null,
      change_note: "initial",
      task_id: null,
      run_id: null,
      source_machine_path: "/opt/shiguang-machine/workspace/latency.csv",
      created_at: now,
    },
  ],
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const LocationProbe = ({ onChange }: { onChange: (loc: string) => void }) => {
  const location = useLocation();
  onChange(`${location.pathname}${location.search}`);
  return null;
};

const setTextareaValue = (el: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("Artifacts RFC-0008", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    clearPendingHandoff();
    sessionStorage.clear();
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    if (!HTMLElement.prototype.scrollTo) {
      HTMLElement.prototype.scrollTo = vi.fn();
    }
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    queryClient.clear();
    container.remove();
    clearPendingHandoff();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it("renders 交付 list with 6 category filters sending category param (never type)", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.startsWith("/api/artifacts")) return jsonResponse(listFixture);
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/artifacts"]}>
            <ToastProvider>
              <Routes>
                <Route path="/artifacts" element={<ArtifactsPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("Q4 复盘报告"));
    expect(container.querySelector("h1")?.textContent).toBe("交付");
    expect(container.textContent).not.toContain("产出物");
    for (const label of ["全部", "网页", "文档", "数据", "图片", "文件"]) {
      expect(container.textContent).toContain(label);
    }
    expect(requestedUrls[0]).not.toContain("category=");
    expect(requestedUrls[0]).not.toContain("type=");

    const webChip = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(
      (el) => el.textContent?.trim() === "网页",
    )!;
    await act(async () => webChip.click());
    await vi.waitFor(() =>
      expect(requestedUrls.some((url) => url.includes("category=web"))).toBe(true),
    );
    expect(requestedUrls.every((url) => !url.includes("type="))).toBe(true);

    const imageChip = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(
      (el) => el.textContent?.trim() === "图片",
    )!;
    await act(async () => imageChip.click());
    await vi.waitFor(() =>
      expect(requestedUrls.some((url) => url.includes("category=image"))).toBe(true),
    );
  });

  it("rejects invalid ?v= params without falling back to latest", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(detailFixture));
    vi.stubGlobal("fetch", fetchMock);

    for (const search of [
      "?v=0",
      "?v=-1",
      "?v=1.5",
      "?v=01",
      "?v=",
      "?v=1&v=2",
      "?v=999999999999999999999",
    ]) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[`/artifacts/art_csv1${search}`]}>
              <ToastProvider>
                <Routes>
                  <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
                </Routes>
              </ToastProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      expect(container.textContent).toContain("版本号不合法");
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it("keeps pinned ?v=1 locked to v1 revision even after head becomes v2 (different title/type)", async () => {
    let socket: WebSocket;
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          socket = this as unknown as WebSocket;
        }
        close() {}
      },
    );

    const v1Rev = makeRevision({
      id: "rev_1",
      artifact_id: "art_mix",
      version: 1,
      title: "初版文档",
      type: "document",
      mime_type: "text/markdown",
      summary: "第一版摘要",
      content_text: "# 第一版正文",
      task_id: "task_v1",
      source_machine_path: "/work/v1.md",
    });
    const v2Rev = makeRevision({
      id: "rev_2",
      artifact_id: "art_mix",
      version: 2,
      title: "新版网页",
      type: "web",
      mime_type: "text/html",
      summary: "第二版摘要",
      content_text: "<h1>v2 page</h1>",
      task_id: "task_v2",
      source_machine_path: "/work/v2.html",
    });

    let headDetail: ArtifactDetail = {
      artifact: {
        id: "art_mix",
        title: v1Rev.title,
        type: v1Rev.type,
        mime_type: v1Rev.mime_type,
        language: null,
        current_version: 1,
        size_bytes: v1Rev.size_bytes,
        summary: v1Rev.summary,
        task_id: v1Rev.task_id,
        run_id: null,
        source_machine_path: v1Rev.source_machine_path,
        created_at: now,
        updated_at: now,
      },
      current_revision: v1Rev,
      revisions: [{ ...v1Rev }],
    };

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/artifacts/art_mix") return jsonResponse(headDetail);
      if (url === "/api/artifacts/art_mix/versions/1") {
        return jsonResponse({ artifact: headDetail.artifact, revision: v1Rev });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RealtimeProvider>
            <MemoryRouter initialEntries={["/artifacts/art_mix?v=1"]}>
              <ToastProvider>
                <Routes>
                  <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
                </Routes>
              </ToastProvider>
            </MemoryRouter>
          </RealtimeProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("初版文档"));
    expect(container.textContent).toContain("第一版正文");
    expect(container.textContent).toContain("第一版摘要");
    expect(container.querySelector('a[href="/tasks/task_v1"]')).toBeTruthy();
    expect(container.querySelector('a[href="/artifacts/art_mix?v=1"]')).toBeTruthy();
    expect(container.textContent).toContain("/work/v1.md");

    // Head updates to v2 web artifact.
    headDetail = {
      artifact: {
        ...headDetail.artifact,
        title: v2Rev.title,
        type: v2Rev.type,
        mime_type: v2Rev.mime_type,
        current_version: 2,
        summary: v2Rev.summary,
        task_id: v2Rev.task_id,
        source_machine_path: v2Rev.source_machine_path,
      },
      current_revision: v2Rev,
      revisions: [{ ...v2Rev }, { ...v1Rev }],
    };

    await act(async () => {
      socket.onmessage!(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "artifact.published", artifact: headDetail.artifact }),
        }),
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("切换到最新 v2"));
    expect(container.querySelector("h1")?.textContent).toBe("初版文档");
    expect(container.textContent).toContain("第一版正文");
    expect(container.textContent).not.toContain("v2 page");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector('a[href="/tasks/task_v1"]')).toBeTruthy();

    const quoteBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("引用进对话"),
    )!;
    await act(async () => quoteBtn.click());
    expect(readPendingHandoff()).toEqual([
      { id: "art_mix", kind: "artifact", preview: "初版文档", version: 1 },
    ]);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/chat/send")).toBe(false);
  });

  it("writes ?v=N into URL on version switch and keeps open MessageView pinned to v1", async () => {
    let socket: WebSocket;
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          socket = this as unknown as WebSocket;
        }
        close() {}
      },
    );
    const v1Rev = makeRevision({
      id: "rev_1",
      artifact_id: "art_doc1",
      version: 1,
      title: "初稿标题",
      type: "document",
      mime_type: "text/markdown",
      content_text: "# 第一版内容",
    });
    const v2Rev = makeRevision({
      id: "rev_2",
      artifact_id: "art_doc1",
      version: 2,
      title: "终稿标题",
      type: "document",
      mime_type: "text/markdown",
      content_text: "# 第二版内容",
    });

    let currentDetail: ArtifactDetail = {
      artifact: { ...listFixture.items[0]!, title: v2Rev.title, current_version: 2 },
      current_revision: v2Rev,
      revisions: [{ ...v2Rev }, { ...v1Rev }],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url === "/api/artifacts/art_doc1") return jsonResponse(currentDetail);
        if (url === "/api/artifacts/art_doc1/versions/1") {
          return jsonResponse({ artifact: currentDetail.artifact, revision: v1Rev });
        }
        return jsonResponse({}, 404);
      }),
    );

    let currentLoc = "";
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RealtimeProvider>
            <MemoryRouter initialEntries={["/artifacts/art_doc1"]}>
              <ToastProvider>
                <LocationProbe onChange={(loc) => (currentLoc = loc)} />
                <Routes>
                  <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
                </Routes>
                <MessageView
                  message={{
                    id: "out_1",
                    target_channel: "chat",
                    channel: "web",
                    notified: true,
                    dispatch_status: "sent",
                    created_at: now,
                    lineage: {
                      turn_id: "turn_1",
                      trigger_type: "user_message",
                      trigger_source: "chat",
                      origin_message_id: null,
                      source_channel: "web",
                      is_final: true,
                    },
                    parts: [
                      {
                        type: "text",
                        text: "参考了之前的版本",
                        source_artifact_refs: [{ artifact_id: "art_doc1", version: 1 }],
                      },
                      {
                        type: "task_status",
                        task_id: "task_1",
                        title: "撰写报告",
                        status: "done",
                        summary: "已完成",
                        artifact_ref: { artifact_id: "art_doc1", version: 1 },
                      },
                      {
                        type: "artifact",
                        artifact_id: "art_doc1",
                        artifact_type: "document",
                        title: "初稿标题",
                        version: 1,
                      },
                    ],
                  }}
                />
              </ToastProvider>
            </MemoryRouter>
          </RealtimeProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("第二版内容"));
    expect(container.textContent).not.toContain("产出物");
    expect(container.querySelectorAll('a[href="/artifacts/art_doc1?v=1"]').length).toBe(3);

    const previewBtn = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "预览",
    )!;
    await act(async () => previewBtn.click());
    await vi.waitFor(() =>
      expect(container.querySelector("pre")?.textContent).toContain("第一版内容"),
    );

    const v3Rev = { ...v2Rev, id: "rev_3", version: 3, title: "第三版", content_text: "# v3" };
    currentDetail = {
      artifact: { ...currentDetail.artifact, title: "第三版", current_version: 3 },
      current_revision: v3Rev,
      revisions: [{ ...v3Rev }, { ...v2Rev }, { ...v1Rev }],
    };
    await act(async () => {
      socket.onmessage!(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "artifact.published", artifact: currentDetail.artifact }),
        }),
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("# v3".slice(2)));
    expect(container.querySelector("pre")?.textContent).toContain("第一版内容");
    expect(container.textContent).toContain("初稿标题");

    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="版本切换"]')!;
    await act(async () => trigger.click());
    await vi.waitFor(() =>
      expect(
        [...document.querySelectorAll('[role="option"]')].some((el) =>
          el.textContent?.includes("v1"),
        ),
      ).toBe(true),
    );
    const v1Option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("v1"),
    )!;
    await act(async () => v1Option.click());

    await vi.waitFor(() => expect(currentLoc).toBe("/artifacts/art_doc1?v=1"));
  });

  it("renders SVG and ZIP as download-only and PNG bitmap as img", async () => {
    const svgRev = makeRevision({
      id: "rev_svg",
      artifact_id: "art_svg",
      version: 1,
      title: "矢量图.svg",
      type: "file",
      mime_type: "image/svg+xml",
      content_text: null,
      download_url: "/api/artifacts/art_svg/versions/1/download",
    });
    const zipRev = makeRevision({
      id: "rev_zip",
      artifact_id: "art_zip",
      version: 1,
      title: "归档.zip",
      type: "file",
      mime_type: "application/zip",
      content_text: null,
      download_url: "/api/artifacts/art_zip/versions/1/download",
    });
    const pngRev = makeRevision({
      id: "rev_png",
      artifact_id: "art_png",
      version: 1,
      title: "截图.png",
      type: "file",
      mime_type: "image/png",
      content_text: null,
      download_url: "/api/artifacts/art_png/versions/1/download",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url === "/api/artifacts/art_svg") {
          return jsonResponse({
            artifact: { ...listFixture.items[0]!, id: "art_svg", type: "file", current_version: 1 },
            current_revision: svgRev,
            revisions: [svgRev],
          });
        }
        if (url === "/api/artifacts/art_zip") {
          return jsonResponse({
            artifact: { ...listFixture.items[0]!, id: "art_zip", type: "file", current_version: 1 },
            current_revision: zipRev,
            revisions: [zipRev],
          });
        }
        if (url === "/api/artifacts/art_png") {
          return jsonResponse({
            artifact: { ...listFixture.items[0]!, id: "art_png", type: "file", current_version: 1 },
            current_revision: pngRev,
            revisions: [pngRev],
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    for (const id of ["art_svg", "art_zip"]) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter key={id} initialEntries={[`/artifacts/${id}`]}>
              <ToastProvider>
                <Routes>
                  <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
                </Routes>
              </ToastProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(container.textContent).toContain("下载文件"));
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("iframe")).toBeNull();
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter key="art_png" initialEntries={["/artifacts/art_png"]}>
            <ToastProvider>
              <Routes>
                <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.querySelector("img")).toBeTruthy());
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/artifacts/art_png/versions/1/download",
    );
  });

  it("blocks remote images in document artifacts while allowing safe base64 data images", async () => {
    const safeData = "data:image/png;base64,iVBORw0KGgo=";
    const docDetail: ArtifactDetail = {
      artifact: {
        id: "art_doc_img",
        title: "文档图片安全",
        type: "document",
        mime_type: "text/markdown",
        language: null,
        current_version: 1,
        size_bytes: 120,
        summary: "",
        task_id: null,
        run_id: null,
        source_machine_path: null,
        created_at: now,
        updated_at: now,
      },
      current_revision: makeRevision({
        id: "rev_doc_img",
        artifact_id: "art_doc_img",
        version: 1,
        title: "文档图片安全",
        type: "document",
        mime_type: "text/markdown",
        content_text: [
          "![远程图](https://evil.example/pixel.png)",
          "![协议相对](//evil.example/rel.png)",
          "![HTTP图](http://evil.example/http.png)",
          `![内联图](${safeData})`,
          "![SVG数据](data:image/svg+xml;base64,PHN2Zz4=)",
        ].join("\n\n"),
      }),
      revisions: [
        {
          id: "rev_doc_img",
          artifact_id: "art_doc_img",
          version: 1,
          title: "文档图片安全",
          type: "document",
          mime_type: "text/markdown",
          language: null,
          summary: "",
          base_version: null,
          r2_key: null,
          download_url: null,
          size_bytes: 120,
          sha256: null,
          change_note: "initial",
          task_id: null,
          run_id: null,
          source_machine_path: null,
          created_at: now,
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/artifacts/art_doc_img") return jsonResponse(docDetail);
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/artifacts/art_doc_img"]}>
              <Routes>
                <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("文档图片安全"));
    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("src")).toBe(safeData);
    expect(imgs[0]?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(container.textContent).toContain("[图片: 远程图]");
    expect(container.textContent).toContain("[图片: 协议相对]");
    expect(container.textContent).toContain("[图片: HTTP图]");
    expect(container.textContent).toContain("[图片: SVG数据]");
  });

  it("handshakes ArtifactWebPreview with nonce and posts html strictly once", async () => {
    await act(async () => {
      root.render(<ArtifactWebPreview cacheKey="art_web@1" html="<h1>Hello</h1>" title="交互页" />);
    });

    const iframe = container.querySelector("iframe")!;
    expect(iframe).toBeTruthy();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    const src = iframe.getAttribute("src")!;
    const [, nonce = ""] = src.split("#");
    expect(src.startsWith("/artifact-preview.html#")).toBe(true);
    expect(nonce.length).toBeGreaterThanOrEqual(16);

    const postMessage = vi.fn();
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage },
      configurable: true,
    });

    // Wrong nonce and wrong origin must be ignored.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          origin: "null",
          data: { type: "shiguang:artifact-preview-ready", nonce: "wrong-nonce-123456" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          origin: "https://evil.example",
          data: { type: "shiguang:artifact-preview-ready", nonce },
        }),
      );
    });
    expect(postMessage).not.toHaveBeenCalled();

    // Valid ready handshake delivers HTML once; repeat ready is ignored.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          origin: "null",
          data: { type: "shiguang:artifact-preview-ready", nonce },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          origin: "null",
          data: { type: "shiguang:artifact-preview-ready", nonce },
        }),
      );
    });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(
      { type: "shiguang:artifact-preview", nonce, html: "<h1>Hello</h1>" },
      "*",
    );
  });

  it("handles ArtifactShareDialog create, one-time link, update, revoke and 409 without auto-retry", async () => {
    let serverState: ArtifactShareState = { share_epoch: 0, share: null };
    let postCount = 0;
    let putBody: unknown = null;
    let deleteIfMatch: string | null = null;
    let conflictNextPost = false;

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/artifacts/art_web/share" && method === "GET") {
          return jsonResponse(serverState);
        }
        if (url === "/api/artifacts/art_web/share" && method === "POST") {
          postCount += 1;
          if (conflictNextPost) {
            conflictNextPost = false;
            serverState = {
              share_epoch: 1,
              share: { version: 1, binding_id: "sbind_ext", updated_at: now },
            };
            return jsonResponse({ error: { code: "SHARE_CONFLICT", message: "conflict" } }, 409);
          }
          const body = JSON.parse(String(init?.body)) as {
            version: number;
            expected_share_epoch: number;
          };
          expect(body).toEqual({ version: 1, expected_share_epoch: 0 });
          serverState = {
            share_epoch: 1,
            share: { version: 1, binding_id: "sbind_1", updated_at: now },
          };
          return jsonResponse({ ...serverState, share_path: "/share/secret_token_once" }, 201);
        }
        if (url === "/api/artifacts/art_web/share" && method === "PUT") {
          putBody = JSON.parse(String(init?.body));
          serverState = {
            share_epoch: 2,
            share: { version: 2, binding_id: "sbind_2", updated_at: now },
          };
          return jsonResponse(serverState);
        }
        if (url === "/api/artifacts/art_web/share" && method === "DELETE") {
          deleteIfMatch = new Headers(init?.headers).get("If-Match");
          serverState = { share_epoch: 3, share: null };
          return jsonResponse(serverState);
        }
        return jsonResponse({}, 404);
      }),
    );

    const renderDialog = (version: number, open = true) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <ArtifactShareDialog
                artifactId="art_web"
                title="交互网页"
                version={version}
                artifactType="web"
                open={open}
                onOpenChange={() => undefined}
              />
            </ToastProvider>
          </QueryClientProvider>,
        );
      });

    // 409 on create must refresh state and NEVER auto-retry POST.
    conflictNextPost = true;
    await renderDialog(1);
    await vi.waitFor(() => expect(document.body.textContent).toContain("HTML 内嵌源码可被保存"));
    const confirmBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("确认公开 v1"),
    )!;
    await act(async () => confirmBtn.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("分享状态已变化"));
    expect(postCount).toBe(1);
    await vi.waitFor(() => expect(document.body.textContent).toContain("当前公开 v1"));

    // Reset and test happy path: create -> one-time link -> update to v2 -> revoke.
    serverState = { share_epoch: 0, share: null };
    postCount = 0;
    await renderDialog(1, false);
    await renderDialog(1, true);
    await vi.waitFor(() => expect(document.body.textContent).toContain("确认公开 v1"));
    const createBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("确认公开 v1"),
    )!;
    await act(async () => createBtn.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("链接仅显示一次"));
    const input = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="一次性公开链接"]',
    )!;
    expect(input.value).toBe(`${window.location.origin}/share/secret_token_once`);
    expect(readPendingHandoff()).toEqual([]);

    // Re-render on v2 to test updating existing share link.
    await renderDialog(2, true);
    const updateBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("更新为 v2"),
    )!;
    await act(async () => updateBtn.click());
    await vi.waitFor(() => expect(putBody).toEqual({ version: 2, binding_id: "sbind_1" }));

    // Revoke sends If-Match with rotated binding_id.
    const revokeBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("撤销公开"),
    )!;
    await act(async () => revokeBtn.click());
    await vi.waitFor(() => expect(deleteIfMatch).toBe("sbind_2"));
  });

  it.each([
    { method: "POST", label: "确认公开 v2", recoveredAction: "撤销公开" },
    { method: "PUT", label: "更新为 v2", recoveredAction: "撤销公开" },
    { method: "DELETE", label: "撤销公开", recoveredAction: "确认公开 v2" },
  ])(
    "reconciles share state after a lost $method response before enabling writes",
    async ({ method, label, recoveredAction }) => {
      const originalShare = { version: 1, binding_id: "sbind_1", updated_at: now };
      let serverState: ArtifactShareState = {
        share_epoch: 1,
        share: method === "POST" ? null : originalShare,
      };
      const calls: string[] = [];
      let reads = 0;
      let resolveRefresh!: (response: Response) => void;
      const refresh = new Promise<Response>((resolve) => {
        resolveRefresh = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          if (String(input) !== "/api/artifacts/art_web/share") return jsonResponse({}, 404);
          const actualMethod = init?.method ?? "GET";
          calls.push(actualMethod);
          if (actualMethod === "GET") {
            reads += 1;
            return reads === 2 ? refresh : jsonResponse(serverState);
          }
          serverState = {
            share_epoch: 2,
            share:
              method === "DELETE" ? null : { ...originalShare, version: 2, binding_id: "sbind_2" },
          };
          throw new TypeError("分享响应丢失");
        }),
      );

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <ArtifactShareDialog
                artifactId="art_web"
                title="交互网页"
                version={2}
                artifactType="web"
                open
                onOpenChange={() => undefined}
              />
            </ToastProvider>
          </QueryClientProvider>,
        );
      });

      const button = (text: string) =>
        [...document.body.querySelectorAll("button")].find(
          (element) => element.textContent?.trim() === text,
        );
      const expectWritesDisabled = () => {
        for (const action of method === "POST" ? [label] : ["更新为 v2", "撤销公开"]) {
          expect(button(action)?.disabled).toBe(true);
        }
      };

      await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
      await act(async () => button(label)!.click());
      await vi.waitFor(() => expect(document.body.textContent).toContain("分享响应丢失"));
      expect(calls).toEqual(["GET", method, "GET"]);
      expectWritesDisabled();

      await act(async () =>
        resolveRefresh(jsonResponse({ error: { message: "读取分享状态失败" } }, 503)),
      );
      await vi.waitFor(() => expect(button("重试")).toBeTruthy());
      expectWritesDisabled();
      await act(async () => button(label)!.click());
      expect(calls).toEqual(["GET", method, "GET"]);

      await act(async () => button("重试")!.click());
      await vi.waitFor(() => expect(button(recoveredAction)?.disabled).toBe(false));
      expect(button(label)).toBeUndefined();
      expect(document.body.querySelector('input[aria-label="一次性公开链接"]')).toBeNull();
      expect(calls).toEqual(["GET", method, "GET", "GET"]);
    },
  );

  it("sends artifact_refs in ChatPage and preserves draft + handoff on 503 MODEL_UNAVAILABLE", async () => {
    const sentBodies: unknown[] = [];
    writePendingHandoff([
      { id: "art_doc1", kind: "artifact", preview: "报告", version: 1 },
      { id: "art_doc1", kind: "artifact", preview: "报告", version: 2 },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === "/api/chat/send" && init?.method === "POST") {
          sentBodies.push(JSON.parse(String(init.body)));
          return jsonResponse(
            {
              error: {
                code: "MODEL_UNAVAILABLE",
                message: "尚未配置可用模型",
                reason: "not_configured",
              },
            },
            503,
          );
        }
        if (url.startsWith("/api/chat/history")) {
          return jsonResponse({ messages: [], user_messages: [], next_cursor: null });
        }
        if (url.startsWith("/api/tasks")) {
          return jsonResponse({ tasks: [] });
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RealtimeProvider>
            <MemoryRouter initialEntries={["/chat"]}>
              <ToastProvider>
                <ChatPage />
              </ToastProvider>
            </MemoryRouter>
          </RealtimeProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("报告 v1"));
    expect(container.textContent).toContain("报告 v2");

    const textarea = container.querySelector("textarea")!;
    await act(async () => setTextareaValue(textarea, "对比这两个版本"));
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    await act(async () => sendBtn.click());

    await vi.waitFor(() => expect(sentBodies).toHaveLength(1));
    expect(sentBodies[0]).toMatchObject({
      text: "对比这两个版本",
      artifact_refs: [
        { artifact_id: "art_doc1", version: 1 },
        { artifact_id: "art_doc1", version: 2 },
      ],
    });
    expect(sentBodies[0]).not.toHaveProperty("artifact_ids");

    await vi.waitFor(() => expect(container.textContent).toContain("前往模型设置"));
    expect(container.querySelector('a[href="/settings?section=model"]')).toBeTruthy();
    expect(textarea.value).toBe("对比这两个版本");
    expect(readPendingHandoff()).toHaveLength(2);
  });
});
