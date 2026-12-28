import type { MemoryFile } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAgent } from "@ui-sdk/react/agent";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, onTestFinished, vi } from "vitest";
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

const agent = createAgent();
const index: MemoryFile = {
  ...file,
  path: "MEMORY.md",
  folder: "",
  title: "记忆索引",
  version: 4,
  content_md: "## 长期决定\n新决定\n\n## 共同经历\n\n## 主题指针",
  revisions: [
    {
      id: "revision",
      source_run_id: "run-4",
      prev_md: "旧决定",
      next_md: "新决定",
      created_at: file.updated_at,
    },
  ],
};
const profile = { ...file, folder: "", path: "PROFILE.md" };

async function renderMemory(url: string, fetchMock: typeof fetch) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  for (const item of [file, index, profile]) client.setQueryData(["memory", item.path], item);
  client.setQueryData(["bootstrap"], { owner: { display_name: "小明" }, bot: { name: "拾光" } });
  client.setQueryData(["memories"], { folders: [] });
  vi.stubGlobal("fetch", fetchMock);
  notifyManager.setNotifyFunction((fn) => act(() => fn()));
  onTestFinished(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[url]}>
          <ToastProvider>
            <MemoriesPage />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return { client, container };
}

const click = async (name: string) => {
  const button = [...document.querySelectorAll<HTMLElement>('button,[role="menuitem"]')].find(
    (el) => el.getAttribute("aria-label") === name || el.textContent?.trim() === name,
  );
  expect(button, name).toBeTruthy();
  await act(async () => button!.click());
};

const edit = async (draft: string) => {
  await click("编辑记忆");
  const textarea = document.querySelector<HTMLTextAreaElement>('[aria-label="记忆内容"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      textarea,
      draft,
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return textarea;
};

it("opens the index from the memory menu, edits it with a baseline and returns home", async () => {
  const content = index.content_md.replace("新决定", "修正决定");
  const put = vi.fn();
  const { container } = await renderMemory("/memories", async (_input, init) => {
    if (init?.method === "PUT") {
      put(JSON.parse(String(init.body)));
      return Response.json({ file: { ...index, version: 5, content_md: content } });
    }
    return Response.json({ folders: [] });
  });
  expect(container.textContent).not.toContain("新决定");
  expect(agent.snapshot().map((item) => item.label)).toContain("记忆操作");
  await act(async () => {
    const result = await agent.act({
      steps: [{ ref: "记忆操作", action: "press" }],
    });
    expect(result.ok, result.error?.message).toBe(true);
  });
  await click("记忆索引");
  expect(container.querySelector("h1")?.textContent).toBe("记忆索引");
  expect(container.querySelector('[aria-label="历史版本"]')).toBeTruthy();
  expect(container.querySelector('[aria-label="删除文件"]')).toBeNull();
  await edit(content);
  await click("保存");
  await vi.waitFor(() => expect(container.textContent).toContain("修正决定"));
  expect(put).toHaveBeenCalledWith({ path: index.path, expected_version: 4, content_md: content });
  expect(container.textContent).toContain("v5");
  await click("返回");
  expect(container.textContent).toContain("我对小明的了解");
});

it("links to an index revision and keeps the original draft and baseline on conflict", async () => {
  const key = ["memory", index.path];
  const put = vi.fn();
  const { client } = await renderMemory(
    "/memories?path=MEMORY.md&diff=run-4",
    async (url, init) => {
      if (init?.method === "PUT") {
        put(JSON.parse(String(init.body)));
        return Response.json(
          { error: { code: "VERSION_CONFLICT", message: "文件已更新" } },
          { status: 409 },
        );
      }
      return Response.json(
        String(url).includes("/file?")
          ? { ...index, version: 6, content_md: "最新决定" }
          : { folders: [] },
      );
    },
  );
  expect(document.body.textContent).toContain("版本变更");
  expect(document.body.textContent).toContain("旧决定");
  await click("关闭");
  const area = await edit("修订草稿");
  await act(async () => {
    client.setQueryData(key, { ...index, version: 5, content_md: "并发修改" });
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain("v5"));
  await click("保存");
  await vi.waitFor(() => expect(document.body.textContent).toContain("文件已在别处更新"));
  await click("保留我的草稿");
  expect(area.isConnected).toBe(true);
  expect(area.value).toBe("修订草稿");
  expect(put).toHaveBeenCalledWith({
    path: index.path,
    expected_version: 4,
    content_md: "修订草稿",
  });
  await click("取消");
  await vi.waitFor(() => expect(document.body.textContent).toContain("最新决定"));
});

it("restores an earlier index into a draft and only saves a new revision on confirmation", async () => {
  const put = vi.fn();
  const { container } = await renderMemory("/memories?path=MEMORY.md", async (_input, init) => {
    if (init?.method === "PUT") {
      put(JSON.parse(String(init.body)));
      return Response.json({ file: { ...index, version: 5, content_md: "旧决定" } });
    }
    return Response.json({ folders: [] });
  });
  await click("编辑记忆");
  await click("恢复历史版本");
  const revision = document.querySelector<HTMLElement>('[role="menuitem"]');
  expect(revision).toBeTruthy();
  await act(async () => revision!.click());
  expect(container.querySelector("textarea")?.value).toBe("旧决定");
  expect(container.querySelector<HTMLButtonElement>('[aria-label="恢复历史版本"]')?.disabled).toBe(
    true,
  );
  expect(put).not.toHaveBeenCalled();
  await click("保存");
  await vi.waitFor(() => expect(container.textContent).toContain("v5"));
  expect(put).toHaveBeenCalledWith({ path: index.path, expected_version: 4, content_md: "旧决定" });
});

it("keeps PROFILE editable without exposing deletion", async () => {
  const { container } = await renderMemory("/memories?path=PROFILE.md", vi.fn());
  expect(container.querySelector('[aria-label="删除文件"]')).toBeNull();
  await click("编辑记忆");
  expect(container.querySelector("textarea")?.value).toBe("旧正文");
  await click("取消");
});

it.each(["SOUL.md", "./soul.md", "topics/../SOUL.md", "instructions/rule.md"])(
  "never exposes generic editing or deletion for %s",
  async (path) => {
    const read = vi.fn<typeof fetch>(async () => Response.json({ ...file, path: "SOUL.md" }));
    const { container } = await renderMemory("/memories?path=" + encodeURIComponent(path), read);
    expect(read).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="编辑记忆"],[aria-label="删除文件"]')).toBeNull();
  },
);

it("deletes only the version shown before confirmation and refreshes in place on conflict", async () => {
  const key = ["memory", file.path];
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
  const { client, container } = await renderMemory(`/memories?path=${file.path}`, fetchMock);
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
});
