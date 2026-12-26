import type { MemoryFile } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { MemoriesPage } from "../pages/MemoriesPage";

const file: MemoryFile = {
  path: "topics/note.md",
  folder: "topics",
  title: "笔记",
  version: 1,
  content_md: "旧正文",
  updated_by: "user",
  updated_at: "2026-12-20T10:00:00.000Z",
  source: null,
  references: [],
  revisions: [],
};

it("deletes only the version shown before confirmation and refreshes in place on conflict", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const key = ["memory", file.path];
  client.setQueryData(key, file);
  client.setQueryData(["memories"], { folders: [] });
  const deletes: string[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (input, options) => {
    const url = String(input);
    if (options?.method === "DELETE") {
      deletes.push(url);
      return Response.json(
        { error: { code: "VERSION_CONFLICT", message: "文件已更新" } },
        { status: 409 },
      );
    }
    if (url.startsWith("/api/memories/file?")) {
      return Response.json({ ...file, version: 3, content_md: "最新正文" });
    }
    if (url === "/api/memories") return Response.json({ folders: [] });
    return Response.json({}, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  notifyManager.setNotifyFunction((fn) => act(() => fn()));
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[`/memories?path=${file.path}`]}>
            <ToastProvider>
              <MemoriesPage />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    expect(container.textContent).toContain("旧正文");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="删除文件"]')!.click(),
    );
    await act(async () => {
      client.setQueryData(key, { ...file, version: 2, content_md: "后台更新" });
    });
    await vi.waitFor(() => expect(container.textContent).toContain("后台更新"));
    const confirm = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "删除",
    );
    await act(async () => confirm!.click());
    await vi.waitFor(() => expect(container.textContent).toContain("最新正文"));
    expect(deletes).toEqual(["/api/memories/file?path=topics%2Fnote.md&expected_version=1"]);
    expect(container.textContent).not.toContain("删除这个记忆文件？");
    expect(container.textContent).not.toContain("记忆文件已删除");
    expect(fetchMock).toHaveBeenCalledWith("/api/memories", expect.anything());
  } finally {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
