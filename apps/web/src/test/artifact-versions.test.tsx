import type { ArtifactDetail } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactPreview } from "../components/ArtifactPreview";
import { clearPendingHandoff, readPendingHandoff } from "../lib/handoff";
import { ArtifactDetailPage } from "../pages/ArtifactDetailPage";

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

  it("renders web HTML as escaped source", () => {
    act(() => {
      root.render(
        <ArtifactPreview revision={{...detail.current_revision,content_text:'<script>alert("x")</script>'}} />,
      );
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe('<script>alert("x")</script>');
  });
});
