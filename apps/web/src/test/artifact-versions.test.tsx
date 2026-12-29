import type { ArtifactDetail } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactPreview } from "../components/ArtifactPreview";
import { clearPendingHandoff, readPendingHandoff } from "../lib/handoff";
import { ArtifactDetailPage } from "../pages/ArtifactDetailPage";
import { TaskDetailPage } from "../pages/TaskDetailPage";
import { ToastProvider } from "../components/toast";

const now = "2026-12-23T06:00:00.000Z";
const detail: ArtifactDetail = {
  artifact: {
    id: "web_1",
    title: "Unsafe page",
    type: "web",
    mime_type: "text/html",
    language: "html",
    current_version: 2,
    size_bytes: 80,
    summary: "",
    task_id: null,
    run_id: null,
    source_machine_path: null,
    created_at: now,
    updated_at: now,
  },
  current_revision: {
    id: "rev_2",
    artifact_id: "web_1",
    version: 2,
    title: "Unsafe page",
    type: "web",
    language: "html",
    summary: "",
    base_version: 1,
    mime_type: "text/html",
    content_text: "<script>window.evil = true</script>",
    r2_key: null,
    download_url: null,
    size_bytes: 80,
    sha256: null,
    change_note: "v2",
    task_id: null,
    run_id: null,

    source_machine_id: null,
    source_machine_path: null,
    created_at: now,
  },
  revisions: [
    {
      id: "rev_2",
      artifact_id: "web_1",
      version: 2,
      title: "Unsafe page",
      type: "web",
      language: "html",
      summary: "",
      base_version: 1,
      mime_type: "text/html",
      r2_key: null,
      download_url: null,
      size_bytes: 80,
      sha256: null,
      change_note: "v2",
      task_id: null,
      run_id: null,

      source_machine_id: null,
      source_machine_path: null,
      created_at: now,
    },
    {
      id: "rev_1",
      artifact_id: "web_1",
      version: 1,
      title: "Unsafe page",
      type: "web",
      language: "html",
      summary: "",
      base_version: null,
      mime_type: "text/html",
      r2_key: null,
      download_url: null,
      size_bytes: 80,
      sha256: null,
      change_note: "v1",
      task_id: null,
      run_id: null,

      source_machine_id: null,
      source_machine_path: null,
      created_at: now,
    },
  ],
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("artifact version URLs and web source preview", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    clearPendingHandoff();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    clearPendingHandoff();
    vi.unstubAllGlobals();
  });

  it("opens a fresh sandbox for same-length revisions with identical prefixes", async () => {
    const preview = async (version: number) => {
      await act(async () =>
        root.render(
          <ArtifactPreview
            revision={{
              ...detail.current_revision,
              type: "web",
              id: `rev_${version}`,
              version,
              content_text: " ".repeat(80) + version,
            }}
          />,
        ),
      );
      const frame = container.querySelector("iframe");
      expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
      expect(frame?.getAttribute("src")).toBe("/artifact-preview.html");
      expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(frame?.hasAttribute("srcdoc")).toBe(false);
      expect(container.querySelector("script")).toBeNull();
      return frame;
    };
    const first = await preview(1);
    expect(await preview(2)).not.toBe(first);
  });

  it("loads exactly ?v=1, keeps the quote pinned, and rejects duplicate versions", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/artifacts/web_1") return jsonResponse(detail);
      if (url === "/api/artifacts/web_1/versions/1") {
        return jsonResponse({
          artifact: detail.artifact,
          revision: { ...detail.current_revision, id: "rev_1", version: 1, content_text: "v1" },
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.unmount();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/artifacts/web_1?v=1"]}>
            <Routes>
              <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("v1"));
    const quote = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("引用"),
    );
    await act(async () => quote?.click());
    expect(readPendingHandoff()).toEqual([
      { id: "web_1", kind: "artifact", preview: "Unsafe page", version: 1 },
    ]);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("?v=1"))).toBe(false);

    await act(async () => {
      root.unmount();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/artifacts/web_1?v=1&v=2"]}>
            <Routes>
              <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("版本参数无效"));
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input) === "/api/artifacts/web_1"),
    ).toHaveLength(1);
  });

  it("renders compact web HTML as escaped source", () => {
    act(() => {
      root.render(
        <ArtifactPreview
          compact
          revision={{ ...detail.current_revision, content_text: '<script>alert("x")</script>' }}
        />,
      );
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe('<script>alert("x")</script>');
  });

  it("keeps distinct titles per revision on TaskDetailPage and pins download URL on ArtifactDetailPage", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url === "/api/tasks/task_ver") {
          return jsonResponse({
            task: {
              id: "task_ver",
              kind: "one_off",
              title: "版本对比任务",
              prompt: "对比两版",
              status: "done",
              source: "user_request",
              source_channel: "web",
              origin_channel: "web",
              target_channel: "web",
              effort: "medium",
              is_system: false,
              expected_outputs: [],
              triggers: [],
              schedule: null,
              latest_run_id: "run_ver",
              latest_conclusion: null,
              turn_id: null,
              origin_message_id: null,
              has_unseen_result: false,
              created_at: now,
              updated_at: now,
            },
            runs: [
              {
                id: "run_ver",
                task_id: "task_ver",
                conversation_id: 1,
                status: "done",
                trigger_type: "user_message",
                trigger_source: "chat",
                source_channel: "web",
                turn_id: null,
                origin_message_id: null,
                conclusion: null,
                artifact_refs: [
                  { artifact_id: "web_1", version: 1 },
                  { artifact_id: "web_1", version: 2 },
                ],
                has_unseen_result: false,
                started_at: now,
                completed_at: now,
                updated_at: now,
              },
            ],
            latest_steps: [],
            artifacts: [
              { ...detail.revisions[0]!, version: 2, title: "第二版标题" },
              { ...detail.revisions[1]!, version: 1, title: "第一版标题" },
            ],
            messages: [],
            user_messages: [],
          });
        }
        if (url === "/api/artifacts/web_1") return jsonResponse(detail);
        if (url === "/api/artifacts/web_1/versions/1") {
          return jsonResponse({
            artifact: detail.artifact,
            revision: { ...detail.current_revision, id: "rev_1", version: 1, title: "第一版标题" },
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/tasks/task_ver"]}>
              <Routes>
                <Route path="/tasks/:id" element={<TaskDetailPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      const v1Link = container.querySelector('a[href="/artifacts/web_1?v=1"]');
      const v2Link = container.querySelector('a[href="/artifacts/web_1?v=2"]');
      expect(v1Link?.textContent).toContain("第一版标题");
      expect(v2Link?.textContent).toContain("第二版标题");
    });

    await act(async () => {
      root.unmount();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/artifacts/web_1?v=1"]}>
              <Routes>
                <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('a[href="/api/artifacts/web_1/versions/1/download"]'),
      ).toBeTruthy();
    });
  });
});
