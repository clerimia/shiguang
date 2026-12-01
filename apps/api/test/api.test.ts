import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BASE = "https://shiguang.test";

const login = async (): Promise<string> => {
  const response = await SELF.fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode: "test-passcode" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  expect(cookie).toBeTruthy();
  return cookie!;
};

const api = async (path: string, cookie: string, init?: RequestInit): Promise<Response> =>
  SELF.fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      cookie,
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  });

interface MockStep {
  tool: string;
  args?: Record<string, unknown>;
}

/**
 * Drives the mock agent through a fixed list of tool calls and waits until the
 * run finishes. The mock reads the `[mock]{...}` directive from the user
 * message, so no real model is involved.
 */
const runMockAgent = async (cookie: string, tools: MockStep[]): Promise<void> => {
  const directive = JSON.stringify({ tools });
  const sent = await api("/api/chat/send", cookie, {
    method: "POST",
    body: JSON.stringify({ text: `[mock]${directive}`, client_event_id: crypto.randomUUID() }),
  });
  expect(sent.status).toBe(202);

  for (let attempt = 0; attempt < 60; attempt += 1) {
    const history = await api("/api/chat/history", cookie);
    const data = (await history.json()) as {
      messages: Array<{ render_type: string; payload: { markdown?: string } }>;
    };
    const finished = data.messages.some(
      (message) =>
        message.render_type === "text_bubble" &&
        (message.payload.markdown ?? "").includes("已按指令完成"),
    );
    if (finished) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("mock agent run did not finish in time");
};

describe("auth", () => {
  it("rejects a wrong passcode and accepts the configured one", async () => {
    const denied = await SELF.fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: "nope" }),
    });
    expect(denied.status).toBe(401);

    const cookie = await login();
    const bootstrap = await api("/api/bootstrap", cookie);
    expect(bootstrap.status).toBe(200);
    const data = (await bootstrap.json()) as { needs_onboarding: boolean };
    expect(data.needs_onboarding).toBe(true);
  });

  it("requires auth for API routes", async () => {
    const response = await SELF.fetch(`${BASE}/api/corridor/atoms`);
    expect(response.status).toBe(401);
  });
});

describe("time corridor", () => {
  it("captures, threads, searches and deletes without waking the agent", async () => {
    const cookie = await login();
    const token = `时间管理实验-${crypto.randomUUID().slice(0, 8)}`;

    const created = await api("/api/corridor/atoms", cookie, {
      method: "POST",
      body: JSON.stringify({ content: `${token} 今天试了番茄钟` }),
    });
    expect(created.status).toBe(201);
    const atom = (await created.json()) as { id: string; reply_count: number };
    expect(atom.id).toMatch(/^atom_/);
    expect(atom.reply_count).toBe(0);

    const reply = await api(`/api/corridor/atoms/${atom.id}/replies`, cookie, {
      method: "POST",
      body: JSON.stringify({ content: "补充：下午效率更高" }),
    });
    expect(reply.status).toBe(201);

    const thread = await api(`/api/corridor/atoms/${atom.id}/replies`, cookie);
    const threadData = (await thread.json()) as {
      root: { reply_count: number };
      replies: unknown[];
    };
    expect(threadData.root.reply_count).toBe(1);
    expect(threadData.replies).toHaveLength(1);

    const search = await api(`/api/corridor/atoms?q=${encodeURIComponent("时间管理")}`, cookie);
    const searchData = (await search.json()) as { items: Array<{ id: string }> };
    expect(searchData.items.some((item) => item.id === atom.id)).toBe(true);

    const removed = await api(`/api/corridor/atoms/${atom.id}`, cookie, { method: "DELETE" });
    expect(removed.status).toBe(200);
    const after = await api(`/api/corridor/atoms/${atom.id}/replies`, cookie);
    expect(after.status).toBe(404);
  });
});

describe("memory", () => {
  it("returns a tree, saves with optimistic locking and protects the index", async () => {
    const cookie = await login();
    const treeResponse = await api("/api/memories", cookie);
    const tree = (await treeResponse.json()) as { core_index_path: string };
    expect(tree.core_index_path).toBe("MEMORY.md");

    const fileResponse = await api("/api/memories/file?path=MEMORY.md", cookie);
    const file = (await fileResponse.json()) as { content_md: string; version: number };

    const saved = await api("/api/memories/file", cookie, {
      method: "PUT",
      body: JSON.stringify({
        path: "MEMORY.md",
        content_md: `${file.content_md}\n\n- 测试写入`,
        expected_version: file.version,
      }),
    });
    expect(saved.status).toBe(200);

    const stale = await api("/api/memories/file", cookie, {
      method: "PUT",
      body: JSON.stringify({
        path: "MEMORY.md",
        content_md: "过期写入",
        expected_version: file.version,
      }),
    });
    expect(stale.status).toBe(409);

    const blocked = await api("/api/memories/file?path=MEMORY.md", cookie, { method: "DELETE" });
    expect(blocked.status).toBe(400);
  });
});

describe("memory write guard", () => {
  const readIndex = async (cookie: string) => {
    const response = await api("/api/memories/file?path=MEMORY.md", cookie);
    return (await response.json()) as { content_md: string; version: number };
  };

  const userEdit = async (cookie: string, note: string) => {
    const file = await readIndex(cookie);
    const content = `${file.content_md}\n\n- ${note}`;
    const saved = await api("/api/memories/file", cookie, {
      method: "PUT",
      body: JSON.stringify({
        path: "MEMORY.md",
        content_md: content,
        expected_version: file.version,
      }),
    });
    expect(saved.status).toBe(200);
    return { content, version: file.version + 1 };
  };

  it("refuses an agent write that would overwrite a user edit the agent never read", async () => {
    const cookie = await login();
    const user = await userEdit(cookie, "用户补充：这一条不能被覆盖");

    await runMockAgent(cookie, [
      { tool: "memory_write", args: { path: "MEMORY.md", content_md: "助手想覆盖的内容" } },
    ]);

    const current = await readIndex(cookie);
    expect(current.content_md).toBe(user.content);
    expect(current.version).toBe(user.version);
  });

  it("refuses an agent write that carries a stale version", async () => {
    const cookie = await login();
    const before = await readIndex(cookie);
    const user = await userEdit(cookie, "用户补充：第二条");

    await runMockAgent(cookie, [
      {
        tool: "memory_write",
        args: {
          path: "MEMORY.md",
          content_md: "助手想覆盖的内容",
          expected_version: before.version,
        },
      },
    ]);

    const current = await readIndex(cookie);
    expect(current.content_md).toBe(user.content);
    expect(current.version).toBe(user.version);
  });

  it("allows an agent write once it has read the current version", async () => {
    const cookie = await login();
    const before = await readIndex(cookie);
    const agentContent = `${before.content_md}\n\n- 助手补充的一条`;

    await runMockAgent(cookie, [
      { tool: "memory_read", args: { path: "MEMORY.md" } },
      { tool: "memory_write", args: { path: "MEMORY.md", content_md: agentContent } },
    ]);

    const current = await readIndex(cookie);
    expect(current.content_md).toBe(agentContent);
    expect(current.version).toBe(before.version + 1);
  });
});

describe("routines", () => {
  it("validates cron expressions and schedules the next run", async () => {
    const cookie = await login();
    const invalid = await api("/api/routines", cookie, {
      method: "POST",
      body: JSON.stringify({ title: "坏任务", prompt: "测试", cron_expr: "not-a-cron" }),
    });
    expect(invalid.status).toBe(400);

    const created = await api("/api/routines", cookie, {
      method: "POST",
      body: JSON.stringify({ title: "每日回顾", prompt: "回顾今天", cron_expr: "0 22 * * *" }),
    });
    expect(created.status).toBe(201);
    const data = (await created.json()) as { routine: { id: string; next_run_at: string } };
    expect(data.routine.next_run_at).toBeTruthy();

    const list = await api("/api/routines", cookie);
    const listData = (await list.json()) as { routines: unknown[] };
    expect(listData.routines).toHaveLength(1);

    const deleted = await api(`/api/routines/${data.routine.id}`, cookie, { method: "DELETE" });
    expect(deleted.status).toBe(200);
  });
});

describe("chat with the mock agent", () => {
  it("fast-acks, stores the user message and produces an outbox reply", async () => {
    const cookie = await login();
    const text = `你好，帮我记住明天要早起-${crypto.randomUUID().slice(0, 6)}`;
    const sent = await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify({ text, client_event_id: crypto.randomUUID() }),
    });
    expect(sent.status).toBe(202);

    let replyFound = false;
    for (let attempt = 0; attempt < 40 && !replyFound; attempt += 1) {
      const history = await api("/api/chat/history", cookie);
      const data = (await history.json()) as {
        messages: Array<{ render_type: string; payload: { markdown?: string } }>;
        user_messages: Array<{ content: string }>;
      };
      expect(data.user_messages.some((message) => message.content.includes(text))).toBe(true);
      replyFound = data.messages.some((message) => message.render_type === "text_bubble");
      if (!replyFound) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(replyFound).toBe(true);
  });
});
