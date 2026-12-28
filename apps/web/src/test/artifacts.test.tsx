import type { ArtifactDetail, ArtifactListResponse } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageView } from "../components/MessageView";
import { ToastProvider } from "../components/toast";
import { RealtimeProvider } from "../lib/realtime";
import { clearPendingHandoff, readPendingHandoff } from "../lib/handoff";
import { ArtifactDetailPage } from "../pages/ArtifactDetailPage";
import { ArtifactsPage } from "../pages/ArtifactsPage";

const now = "2026-12-23T06:00:00.000Z";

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
  current_revision: {
    id: "rev_1",
    artifact_id: "art_csv1",
    version: 1,
    title: "延迟统计表",
    type: "data",
    language: null,
    summary: "各节点 P95 数据",
    base_version: null,
    mime_type: "text/csv",
    content_text: "region,p95_ms\ntokyo,42\nsingapore,68",
    r2_key: null,
    download_url: null,
    size_bytes: 420,
    sha256: null,
    change_note: "initial",
    task_id: null,
    run_id: null,

    source_machine_id: null,
    source_machine_path: "/opt/shiguang-machine/workspace/latency.csv",
    created_at: now,
  },
  revisions: [
    {
      id: "rev_1",
      artifact_id: "art_csv1",
      version: 1,
      title: "延迟统计表",
      type: "data",
      language: null,
      summary: "各节点 P95 数据",
      base_version: null,
      mime_type: "text/csv",
      r2_key: null,
      download_url: null,
      size_bytes: 420,
      sha256: null,
      change_note: "initial",
      task_id: null,
      run_id: null,

      source_machine_id: null,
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

describe("Artifacts pages", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    clearPendingHandoff();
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
    clearPendingHandoff();
    vi.unstubAllGlobals();
  });

  it("refreshes list, detail and open Chat preview without invalidating historical revisions", async () => {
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
    const id = detailFixture.artifact.id;
    const history = ["artifact", id, "version", 1];
    queryClient.setQueryData(history, detailFixture.current_revision);
    let latest = detailFixture;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url === `/api/artifacts/${id}/versions/1`) {
          return jsonResponse({
            artifact: detailFixture.artifact,
            revision: detailFixture.current_revision,
          });
        }
        if (url === `/api/artifacts/${id}`) return jsonResponse(latest);
        return jsonResponse({ items: [latest.artifact], next_cursor: null });
      }),
    );
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RealtimeProvider>
            <MemoryRouter initialEntries={[`/artifacts/${id}`]}>
              <ToastProvider>
                <ArtifactsPage />
                <Routes>
                  <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
                </Routes>
                <MessageView
                  message={{
                    id: "out",
                    target_channel: "chat",
                    channel: "web",
                    notified: true,
                    dispatch_status: "sent",
                    created_at: now,
                    lineage: {
                      turn_id: "turn",
                      trigger_type: "user_message",
                      trigger_source: "chat",
                      origin_message_id: null,
                      source_channel: "web",
                      is_final: true,
                    },
                    parts: [
                      {
                        type: "artifact",
                        artifact_id: id,
                        artifact_type: "data",
                        title: "旧版本",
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
    await vi.waitFor(() =>
      expect(container.querySelector("table")?.textContent).toContain("tokyo"),
    );
    const preview = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "预览",
    );
    await act(async () => preview!.click());
    await vi.waitFor(() => expect(container.querySelector("pre")?.textContent).toContain("tokyo"));
    const revision = {
      ...detailFixture.current_revision,
      version: 2,
      id: "rev_2",
      base_version: 1,
      content_text: "region,p95_ms\nosaka,18",
    };
    latest = {
      artifact: { ...detailFixture.artifact, current_version: 2, title: "新版统计" },
      current_revision: revision,
      revisions: [revision, ...detailFixture.revisions],
    };
    await act(async () => {
      socket.onmessage!(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "artifact.published", artifact: latest.artifact }),
        }),
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("table")?.textContent).toContain("osaka");
      expect(container.querySelector("pre")?.textContent).toContain("tokyo");
      expect(container.querySelectorAll(`a[href="/artifacts/${id}"]`)).toHaveLength(1);
      for (const link of container.querySelectorAll(`a[href="/artifacts/${id}"]`)) {
        expect(link.textContent).toContain("新版统计");
        expect(link.textContent).toContain("v2");
      }
    });
    expect(queryClient.getQueryState(history)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryData(history)).toEqual(detailFixture.current_revision);
  });

  it("renders list with type filter pills and artifact metadata", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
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
    expect(container.textContent).toContain("v2");
    expect(container.textContent).toContain("延迟统计表");
    expect(container.textContent).toContain("全部");
    expect(container.textContent).toContain("文档");
    expect(container.textContent).toContain("网页");
    expect(container.textContent).toContain("图片");
    expect(container.textContent).toContain("数据");
    expect(container.textContent).toContain("文件");
  });

  it("renders CSV data table and populates handoff queue on 引用进对话 without auto-sending", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/artifacts/art_csv1") return jsonResponse(detailFixture);
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/artifacts/art_csv1"]}>
            <ToastProvider>
              <Routes>
                <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("tokyo"));
    expect(container.querySelector("table")).toBeTruthy();

    const quoteBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("引用进对话"),
    )!;
    await act(async () => quoteBtn.click());

    expect(readPendingHandoff()).toEqual([
      { id: "art_csv1", kind: "artifact", preview: "延迟统计表", version: 1 },
    ]);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/chat/send")).toBe(false);
  });

  it("switches from v2 to v1 and unwraps { artifact, revision } cleanly", async () => {
    const v2Detail: ArtifactDetail = {
      artifact: { ...listFixture.items[0]!, current_version: 2 },
      current_revision: {
        id: "rev_2",
        artifact_id: "art_doc1",
        version: 2,
        title: "Q4 复盘报告",
        type: "document",
        language: null,
        summary: "核心产出与下季度计划",
        base_version: 1,
        mime_type: "text/markdown",
        content_text: "# 第二版内容",
        r2_key: null,
        download_url: null,
        size_bytes: 120,
        sha256: null,
        change_note: "v2",
        task_id: "task_1",
        run_id: "run_1",

        source_machine_id: null,
        source_machine_path: null,
        created_at: now,
      },
      revisions: [
        {
          id: "rev_2",
          artifact_id: "art_doc1",
          version: 2,
          title: "Q4 复盘报告",
          type: "document",
          language: null,
          summary: "核心产出与下季度计划",
          base_version: 1,
          mime_type: "text/markdown",
          r2_key: null,
          download_url: null,
          size_bytes: 120,
          sha256: null,
          change_note: "v2",
          task_id: "task_1",
          run_id: "run_1",

          source_machine_id: null,
          source_machine_path: null,
          created_at: now,
        },
        {
          id: "rev_1",
          artifact_id: "art_doc1",
          version: 1,
          title: "Q4 复盘报告",
          type: "document",
          language: null,
          summary: "核心产出与下季度计划",
          base_version: null,
          mime_type: "text/markdown",
          r2_key: null,
          download_url: null,
          size_bytes: 80,
          sha256: null,
          change_note: "v1",
          task_id: "task_1",
          run_id: "run_1",

          source_machine_id: null,
          source_machine_path: null,
          created_at: now,
        },
      ],
    };

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/artifacts/art_doc1") return jsonResponse(v2Detail);
      if (url === "/api/artifacts/art_doc1/versions/1") {
        return jsonResponse({
          artifact: v2Detail.artifact,
          revision: {
            ...v2Detail.current_revision,
            id: "rev_1",
            version: 1,
            content_text: "# 第一版内容",
          },
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/artifacts/art_doc1"]}>
            <ToastProvider>
              <Routes>
                <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("第二版内容"));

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

    await vi.waitFor(() => expect(container.textContent).toContain("第一版内容"));
    expect(container.textContent).toContain("正在查看 v1");
  });
});
