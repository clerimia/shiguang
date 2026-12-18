import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  evictDurableObject,
  runDurableObjectAlarm,
  SELF,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getHub } from "../src/durable/user-hub";
import { emptyUsage } from "../src/agent/pi-providers";
import { migrate, staleInstructionRewrites } from "../src/durable/schema";
import { appendOutboxMessageIdempotent, markOutboxSent } from "../src/durable/repos/outbox";
import type { Env } from "../src/env";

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

interface MessagePart {
  type: string;
  text?: string;
  title?: string;
  task_id?: string;
  paths?: string[];
  approval_id?: string;
  workflow_id?: string | null;
  tool_name?: string;
  status?: string;
  expires_at?: string;
}

interface ChatMessage {
  id: string;
  target_channel: string;
  parts: MessagePart[];
  lineage: {
    turn_id: string;
    trigger_type: string;
    trigger_source: string;
    origin_message_id: string | null;
    is_final: boolean;
  };
  notified: boolean;
  created_at: string;
}

interface ChatHistory {
  messages: ChatMessage[];
  user_messages: Array<{ id: string; content: string; turn_id: string | null }>;
}

interface InspectorOverviewPayload {
  inbox_recent: Array<{
    id: string;
    target_session_id: string;
    event_type: string;
    status: string;
  }>;
  active_timers: Array<{ id: string; note: string | null }>;
  outbox_recent: ChatMessage[];
  pending_approvals: Array<{
    id: string;
    session_id: string;
    tool_name: string;
    status: string;
  }>;
  run_traces: Array<{
    id: string;
    session_id: string;
    trigger_source: string;
    steps_count?: number;
    tokens_used: number;
    outcome: string;
  }>;
  latest_dreaming_diffs: Array<{
    run_id: string;
    files: Array<{ path: string }>;
  }>;
  sleeping_tasks?: Array<{
    task_id: number;
    conversation_id: number;
    session_id: string | null;
    kind: string;
    status: string;
    until: string | null;
  }>;
  stats: {
    pending_events: number;
    pending_outbox: number;
    pending_approvals: number;
    active_tasks: number;
    memory_files: number;
  };
}

interface TaskRow {
  id: string;
  title: string;
  status: string;
  source: string;
  conclusion: { kind: string; summary: string; user_facing_message?: string } | null;
  has_unseen_result: boolean;
  routine_id: string | null;
}

const readHistory = async (cookie: string): Promise<ChatHistory> => {
  const response = await api("/api/chat/history", cookie);
  return (await response.json()) as ChatHistory;
};

const waitFor = async (probe: () => Promise<boolean>, attempts = 60): Promise<void> => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("condition did not hold in time");
};

const waitForMessage = async (
  cookie: string,
  matches: (message: ChatMessage) => boolean,
): Promise<ChatMessage> => {
  let found: ChatMessage | null = null;
  await waitFor(async () => {
    const history = await readHistory(cookie);
    found = history.messages.find(matches) ?? null;
    return found !== null;
  });
  return found!;
};

/**
 * Drives the mock agent through a fixed list of tool calls and waits until the
 * run finishes. The mock reads the `[mock]{...}` directive from the user
 * message, so no real model is involved.
 */
const runMockAgent = async (
  cookie: string,
  tools: Array<{ tool: string; args?: Record<string, unknown> }>,
): Promise<ChatMessage[]> => {
  const directive = JSON.stringify({ tools });
  const before = await readHistory(cookie);
  const known = new Set(before.messages.map((message) => message.id));
  const sent = await api("/api/chat/send", cookie, {
    method: "POST",
    body: JSON.stringify({ text: `[mock]${directive}`, client_event_id: crypto.randomUUID() }),
  });
  expect(sent.status).toBe(202);

  let found: ChatMessage[] = [];
  await waitFor(async () => {
    const history = await readHistory(cookie);
    found = history.messages.filter(
      (message) =>
        !known.has(message.id) &&
        message.parts.some(
          (part) => part.type === "text" && (part.text ?? "").includes("已按指令完成"),
        ),
    );
    return found.length > 0;
  });
  return found;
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
  const body = (content: string): string =>
    content
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("<!-- shiguang source:"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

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
    expect(body(current.content_md)).toBe(body(user.content));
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
    expect(body(current.content_md)).toBe(body(user.content));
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
    expect(body(current.content_md)).toBe(body(agentContent));
    expect(current.version).toBe(before.version + 1);
  });

  it("records the source in the body and the runs that referenced the file", async () => {
    const cookie = await login();
    await runMockAgent(cookie, [
      { tool: "memory_read", args: { path: "MEMORY.md" } },
      { tool: "memory_write", args: { path: "MEMORY.md", content_md: "# 记忆索引\n\n- 新的内容" } },
    ]);

    const response = await api("/api/memories/file?path=MEMORY.md", cookie);
    const file = (await response.json()) as {
      content_md: string;
      source: { actor: string; run_id: string | null; at: string } | null;
      references: Array<{ run_id: string }>;
    };

    expect(file.content_md).toContain("<!-- shiguang source:");
    expect(file.source?.actor).toBe("agent");
    expect(file.source?.run_id).toBeTruthy();
    expect(file.references.length).toBeGreaterThan(0);
  });
});

describe("message protocol", () => {
  it("delivers one message that carries the reply and the memory update together", async () => {
    const cookie = await login();
    const before = await readHistory(cookie);

    const messages = await runMockAgent(cookie, [
      { tool: "memory_write", args: { path: "notes/protocol.md", content_md: "# 笔记" } },
    ]);
    const message = messages[0];

    expect(message).toBeTruthy();
    expect(message?.parts.map((part) => part.type)).toEqual(["text", "memory_update"]);
    expect(message?.parts[1]?.paths).toEqual(["notes/protocol.md"]);

    const after = await readHistory(cookie);
    expect(after.messages.length).toBe(before.messages.length + 1);
  });
  it("stores the lineage of a message", async () => {
    const cookie = await login();
    const text = `血缘检查-${crypto.randomUUID().slice(0, 6)}`;
    await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify({ text, client_event_id: crypto.randomUUID() }),
    });

    const found = await waitForMessage(cookie, (message) =>
      message.parts.some((part) => part.type === "text" && (part.text ?? "").includes("我在。")),
    );
    const history = await readHistory(cookie);
    const originMessageId =
      history.user_messages.find((message) => message.content.includes(text))?.id ?? null;

    expect(found.lineage.trigger_type).toBe("user_message");
    expect(found.lineage.turn_id).toBeTruthy();
    expect(found.lineage.origin_message_id).toBe(originMessageId);
    expect(found.lineage.is_final).toBe(true);
  });

  it("keeps a task result out of the main timeline when the run has nothing to say", async () => {
    const cookie = await login();
    const inner = JSON.stringify({
      report: { kind: "success", summary: "查到三本", user_facing_message: "" },
    });
    const outer = JSON.stringify({
      tools: [
        {
          tool: "create_task",
          args: { title: "查书", prompt: `[mock]${inner}` },
        },
      ],
    });
    const sent = await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify({ text: `[mock]${outer}`, client_event_id: crypto.randomUUID() }),
    });
    expect(sent.status).toBe(202);

    let taskId = "";
    await waitFor(async () => {
      const list = await api("/api/tasks", cookie);
      const data = (await list.json()) as { tasks: TaskRow[] };
      const task = data.tasks.find((item) => item.title === "查书");
      if (!task) return false;
      taskId = task.id;
      return true;
    });

    await waitFor(async () => {
      const list = await api("/api/tasks", cookie);
      const data = (await list.json()) as { tasks: TaskRow[] };
      const task = data.tasks.find((item) => item.id === taskId);
      return task?.status === "done";
    });

    const list = await api("/api/tasks", cookie);
    const listed = ((await list.json()) as { tasks: TaskRow[] }).tasks.find(
      (item) => item.id === taskId,
    );
    expect(listed?.conclusion?.summary).toBe("查到三本");
    expect(listed?.has_unseen_result).toBe(true);
    expect(listed?.source).toBe("agent_delegation");

    const history = await readHistory(cookie);
    const taskResults = history.messages.filter(
      (message) =>
        message.lineage.trigger_type === "background_task" &&
        message.parts.every((part) => part.type !== "task_status"),
    );
    expect(taskResults).toHaveLength(0);
  });
});

describe("unified task entity", () => {
  it("lists delegated and requested work in one place and filters by source", async () => {
    const cookie = await login();
    const created = await api("/api/tasks", cookie, {
      method: "POST",
      body: JSON.stringify({
        title: `手动任务-${crypto.randomUUID().slice(0, 6)}`,
        prompt: "做点事",
      }),
    });
    expect(created.status).toBe(201);
    const task = (await created.json()) as TaskRow;
    expect(task.source).toBe("user_request");

    await runMockAgent(cookie, [
      {
        tool: "create_task",
        args: { title: `助手任务-${crypto.randomUUID().slice(0, 6)}`, prompt: "也做点事" },
      },
    ]);

    const all = await api("/api/tasks", cookie);
    const allData = (await all.json()) as { tasks: TaskRow[] };
    expect(allData.tasks.some((item) => item.source === "user_request")).toBe(true);
    expect(allData.tasks.some((item) => item.source === "agent_delegation")).toBe(true);

    const filtered = await api("/api/tasks?source=agent_delegation", cookie);
    const filteredData = (await filtered.json()) as { tasks: TaskRow[] };
    expect(filteredData.tasks.length).toBeGreaterThan(0);
    expect(filteredData.tasks.every((item) => item.source === "agent_delegation")).toBe(true);
  });

  it("marks a finished task as seen once the user opens it", async () => {
    const cookie = await login();
    const created = await api("/api/tasks", cookie, {
      method: "POST",
      body: JSON.stringify({
        title: `未读检查-${crypto.randomUUID().slice(0, 6)}`,
        prompt: "做点事",
      }),
    });
    const task = (await created.json()) as TaskRow;

    await waitFor(async () => {
      const list = await api("/api/tasks", cookie);
      const data = (await list.json()) as { tasks: TaskRow[] };
      return data.tasks.find((item) => item.id === task.id)?.status === "done";
    });

    const detail = await api(`/api/tasks/${task.id}`, cookie);
    expect(detail.status).toBe(200);

    const list = await api("/api/tasks", cookie);
    const data = (await list.json()) as { tasks: TaskRow[] };
    expect(data.tasks.find((item) => item.id === task.id)?.has_unseen_result).toBe(false);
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

    const detail = await api(`/api/routines/${data.routine.id}`, cookie);
    const detailData = (await detail.json()) as { runs: unknown[] };
    expect(detailData.runs).toEqual([]);

    const list = await api("/api/routines", cookie);
    const listData = (await list.json()) as { routines: unknown[] };
    expect(listData.routines.length).toBeGreaterThan(0);

    const deleted = await api(`/api/routines/${data.routine.id}`, cookie, { method: "DELETE" });
    expect(deleted.status).toBe(200);
  });

  it("lets the agent design a routine in its own session", async () => {
    const cookie = await login();
    const started = await api("/api/routine-setup", cookie, {
      method: "POST",
      body: JSON.stringify({ request: "每天早上八点提醒我看回廊" }),
    });
    expect(started.status).toBe(201);
    const { session } = (await started.json()) as { session: { id: string } };

    let detail: {
      messages: ChatMessage[];
      user_messages: Array<{ content: string }>;
    } = { messages: [], user_messages: [] };
    await waitFor(async () => {
      const response = await api(`/api/routine-setup/${session.id}`, cookie);
      detail = (await response.json()) as typeof detail;
      return detail.messages.length > 0;
    });

    expect(detail.user_messages[0]?.content).toContain("每天早上八点");
    const text = detail.messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "text")?.text;
    expect(text).toBeTruthy();
  });
});

describe("execution profile", () => {
  it("stores the model tier and cost tier the user picked", async () => {
    const cookie = await login();
    const before = await api("/api/profile", cookie);
    expect(before.status).toBe(200);

    const saved = await api("/api/profile", cookie, {
      method: "PUT",
      body: JSON.stringify({ model_tier: "deep", cost_tier: "economy" }),
    });
    expect(saved.status).toBe(200);
    const data = (await saved.json()) as { model_tier: string; cost_tier: string };
    expect(data.model_tier).toBe("deep");
    expect(data.cost_tier).toBe("economy");

    const reset = await api("/api/profile", cookie, {
      method: "PUT",
      body: JSON.stringify({ model_tier: null, cost_tier: null }),
    });
    const resetData = (await reset.json()) as { model_tier: string | null };
    expect(resetData.model_tier).toBeNull();
  });
});

describe("dreaming fork and memory guard", () => {
  it("skips overwriting files changed after the dreaming read version", async () => {
    const cookie = await login();
    const hub = getHub(env as unknown as Env);

    await runMockAgent(cookie, [
      {
        tool: "memory_write",
        args: { path: "notes/dreaming.md", content_md: "# 整理\n\n最初版本" },
      },
    ]);

    const file = (await (
      await api("/api/memories/file?path=notes/dreaming.md", cookie)
    ).json()) as { version: number; content_md: string };

    const edited = await api("/api/memories/file", cookie, {
      method: "PUT",
      body: JSON.stringify({
        path: "notes/dreaming.md",
        content_md: `${file.content_md}\n\n用户改过的版本`,
        expected_version: file.version,
      }),
    });
    expect(edited.status).toBe(200);

    const beforeOverview = (await (
      await api("/api/inspector/overview", cookie)
    ).json()) as InspectorOverviewPayload;
    const knownDreamIds = new Set(
      beforeOverview.run_traces
        .filter((item) => item.trigger_source === "dreaming")
        .map((item) => item.id),
    );

    const directive = JSON.stringify({
      tools: [
        {
          tool: "memory_write",
          args: {
            path: "notes/dreaming.md",
            content_md: "# 整理\n\n夜间改写",
            expected_version: file.version,
          },
        },
      ],
      report: { kind: "partial", summary: "遇到版本冲突，保留用户编辑" },
    });
    await hub.triggerDreaming({ prompt: `[mock]${directive}` });

    await waitFor(async () => {
      const overview = (await (
        await api("/api/inspector/overview", cookie)
      ).json()) as InspectorOverviewPayload;
      return overview.run_traces.some(
        (item) => item.trigger_source === "dreaming" && !knownDreamIds.has(item.id),
      );
    });

    const current = (await (
      await api("/api/memories/file?path=notes/dreaming.md", cookie)
    ).json()) as { content_md: string; version: number };
    expect(current.content_md).toContain("用户改过的版本");
    expect(current.version).toBe(file.version + 1);
  });

  it("forks from root, runs multi-step tools without polluting chat, records traces/diffs/briefing, and blocks protected writes", async () => {
    const cookie = await login();
    const hub = getHub(env as unknown as Env);

    await runMockAgent(cookie, [
      {
        tool: "memory_write",
        args: { path: "notes/weekly.md", content_md: "# 本周记录\n\n周一开始整理" },
      },
    ]);
    const beforeChat = await readHistory(cookie);
    const beforeUserCount = beforeChat.user_messages.length;

    const triggerRes = await api("/api/inspector/dreaming/trigger", cookie, { method: "POST" });
    expect(triggerRes.status).toBe(202);
    const triggerJson = (await triggerRes.json()) as { accepted: boolean; workflow_id: null };
    expect(triggerJson).toEqual({ accepted: true, workflow_id: null });

    const beforeOverview = (await (
      await api("/api/inspector/overview", cookie)
    ).json()) as InspectorOverviewPayload;
    const knownDreamIds = new Set(
      beforeOverview.run_traces
        .filter((item) => item.trigger_source === "dreaming")
        .map((item) => item.id),
    );

    const multiStepPrompt = JSON.stringify({
      tools: [
        { tool: "memory_read", args: { path: "notes/weekly.md" } },
        {
          tool: "memory_write",
          args: {
            path: "notes/weekly.md",
            content_md: "# 本周记录\n\n周一开始整理\n- 夜间归纳要点",
          },
        },
        {
          tool: "memory_write",
          args: { path: "instructions/instructions.md", content_md: "# 越权改写" },
        },
        {
          tool: "memory_delete",
          args: { path: "MEMORY.md" },
        },
        {
          tool: "publish_briefing",
          args: {
            date: "2026-12-18",
            highlights: ["本周要点已归档到 notes/weekly.md"],
            pending_reminders: [{ title: "继续跟进周报", suggested_prompt: "帮我看下周报重点" }],
          },
        },
      ],
      report: { kind: "success", summary: "多步 Dreaming 完成并发布简报" },
      usage: { input: 120, output: 45 },
    });

    await hub.triggerDreaming({ prompt: `[mock]${multiStepPrompt}` });

    let dreamTrace: InspectorOverviewPayload["run_traces"][number] | undefined;
    await waitFor(async () => {
      const overview = (await (
        await api("/api/inspector/overview", cookie)
      ).json()) as InspectorOverviewPayload;
      dreamTrace = overview.run_traces.find(
        (item) =>
          item.trigger_source === "dreaming" &&
          !knownDreamIds.has(item.id) &&
          item.outcome === "sent",
      );
      return Boolean(dreamTrace);
    });

    expect(dreamTrace?.steps_count).toBeGreaterThanOrEqual(4);
    expect(dreamTrace?.tokens_used).toBeGreaterThan(0);

    const afterChat = await readHistory(cookie);
    expect(afterChat.user_messages.length).toBe(beforeUserCount);
    expect(afterChat.messages.some((m) => m.lineage.trigger_type === "dreaming")).toBe(true);

    const weekly = (await (
      await api("/api/memories/file?path=notes/weekly.md", cookie)
    ).json()) as { content_md: string };
    expect(weekly.content_md).toContain("夜间归纳要点");

    const instructions = (await (
      await api("/api/memories/file?path=instructions/instructions.md", cookie)
    ).json()) as { content_md: string };
    expect(instructions.content_md).not.toContain("越权改写");

    const index = (await (await api("/api/memories/file?path=MEMORY.md", cookie)).json()) as {
      path: string;
    };
    expect(index.path).toBe("MEMORY.md");

    const overview = (await (
      await api("/api/inspector/overview", cookie)
    ).json()) as InspectorOverviewPayload;
    expect(
      overview.latest_dreaming_diffs.some((diff) =>
        diff.files.some((file) => file.path === "notes/weekly.md"),
      ),
    ).toBe(true);

    const briefings = (await (await api("/api/briefings", cookie)).json()) as {
      items: Array<{ date: string; highlights: string[] }>;
    };
    expect(briefings.items.some((item) => item.date === "2026-12-18")).toBe(true);

    const ownerStub = (env as unknown as Env).USER_HUB.get(
      (env as unknown as Env).USER_HUB.idFromName("owner"),
    );
    const forkCheck = await runInDurableObject(ownerStub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const session = await db.get<{ conversation_id: number | null }>(
        "SELECT conversation_id FROM sessions WHERE id = ?",
        dreamTrace!.session_id,
      );
      const conv = session?.conversation_id
        ? await db.get<{ parent_id: number | null }>(
            "SELECT CAST(json_extract(record, '$.parent.conversationId') AS INTEGER) AS parent_id FROM pi_conversations WHERE id = ?",
            session.conversation_id,
          )
        : null;
      return { conversationId: session?.conversation_id, parentId: conv?.parent_id ?? null };
    });
    expect(forkCheck.conversationId).toBeGreaterThan(1);
    expect(forkCheck.parentId).toBe(1);
  });
});

it("allows an authenticated manual probe only after the automatic window closes", async () => {
  const path = "/api/inspector/model/probe";
  const post = { method: "POST" };
  expect((await SELF.fetch(BASE + path, post)).status).toBe(401);
  const cookie = await login();
  const probe = async () => {
    const response = await api(path, cookie, post);
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await probe()).toEqual({ status: "healthy" });
  const hub = getHub(env as unknown as Env);
  await runInDurableObject(hub, async (instance) => {
    await instance["guard"].observe(
      { stopReason: "error", errorMessage: "billing", usage: emptyUsage() },
      "chat",
    );
  });
  expect(await probe()).toEqual({ status: "automatic" });
  await hub.advanceClock(6 * 3600_000 + 1);
  expect(await probe()).toEqual({ status: "recovered" });
  expect(await probe()).toEqual({ status: "healthy" });
});

describe("outbox idempotency", () => {
  it("keeps one sent message for repeated outage and daily notifications", async () => {
    const typedEnv = env as unknown as Env;
    const stub = typedEnv.USER_HUB.get(
      typedEnv.USER_HUB.idFromName(`outbox-idempotency-${crypto.randomUUID()}`),
    );

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const lineage = {
        turn_id: "turn_model_guard",
        trigger_type: "user_message" as const,
        trigger_source: "model_guard",
        origin_message_id: null,
        is_final: true,
      };
      const first = await appendOutboxMessageIdempotent(
        db,
        {
          targetChannel: "chat",
          parts: [{ type: "text", text: "我暂时连不上模型，稍后会自动尝试恢复。" }],
          lineage,
          notified: true,
          runAnswerId: "outage:2026-12-18T04:00:00.000Z",
        },
        100,
      );
      await markOutboxSent(db, [first.message.id]);

      const repeated = await appendOutboxMessageIdempotent(
        db,
        {
          targetChannel: "chat",
          parts: [{ type: "text", text: "不应覆盖已经写入的通知" }],
          lineage,
          notified: true,
          runAnswerId: "outage:2026-12-18T04:00:00.000Z",
        },
        200,
      );
      await appendOutboxMessageIdempotent(
        db,
        {
          targetChannel: "chat",
          parts: [{ type: "text", text: "今天的用量已到上限，我们明天再聊。" }],
          lineage,
          notified: true,
          runAnswerId: "daily:2026-12-18T00:00:00.000Z",
        },
        300,
      );
      const rows = await db.all<{
        run_answer_id: string | null;
        dispatch_status: string;
        parts_json: string;
      }>("SELECT run_answer_id, dispatch_status, parts_json FROM outbox ORDER BY created_at");
      const indexes = await db.all<{ name: string; sql: string | null }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_outbox_run_answer'",
      );
      return { first, repeated, rows, indexes };
    });

    expect(outcome.first.inserted).toBe(true);
    expect(outcome.repeated.inserted).toBe(false);
    expect(outcome.repeated.message.id).toBe(outcome.first.message.id);
    expect(outcome.repeated.message.dispatch_status).toBe("sent");
    expect(outcome.repeated.message.parts).toEqual(outcome.first.message.parts);
    expect(outcome.rows).toHaveLength(2);
    expect(outcome.rows.map((row) => row.run_answer_id)).toEqual([
      "outage:2026-12-18T04:00:00.000Z",
      "daily:2026-12-18T00:00:00.000Z",
    ]);
    expect(outcome.rows[0]?.dispatch_status).toBe("sent");
    expect(outcome.rows[1]?.dispatch_status).toBe("pending");
    expect(outcome.indexes).toHaveLength(1);
    expect(outcome.indexes[0]?.sql).toContain("run_answer_id");
  });
});

describe("schema migration", () => {
  it("upgrades a v1 database to v7 with pi-durable columns and drops retired tables", async () => {
    const typedEnv = env as unknown as Env;
    const stub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("legacy-v1"));

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();

      for (const table of [
        "session_messages",
        "sessions",
        "outbox",
        "routines",
        "run_traces",
        "approvals",
        "event_inbox",
      ]) {
        await db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      await db.exec(
        `CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('main_chat','task','routine_run','dreaming')),
          routine_id TEXT,
          workflow_id TEXT,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running'
            CHECK (status IN ('running','waiting_approval','done','failed','cancelled')),
          source_thread_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      );
      await db.exec(
        `CREATE TABLE session_messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','step','system')),
          step_name TEXT,
          content_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`,
      );
      await db.exec(
        `CREATE TABLE event_inbox (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          target_session_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          available_at INTEGER NOT NULL,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      );
      await db.exec(
        `CREATE TABLE outbox (
          id TEXT PRIMARY KEY,
          target_channel TEXT NOT NULL,
          render_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          dispatch_status TEXT NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN ('pending','sent')),
          created_at INTEGER NOT NULL
        )`,
      );
      await db.exec(
        `CREATE TABLE routines (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          prompt TEXT NOT NULL,
          cron_expr TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          next_run_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      );
      await db.exec(
        `CREATE TABLE run_traces (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          trigger_source TEXT NOT NULL,
          batched_event_count INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          tokens_used INTEGER NOT NULL DEFAULT 0,
          outcome TEXT NOT NULL CHECK (outcome IN ('sent','silent','deferred','failed')),
          created_at INTEGER NOT NULL
        )`,
      );
      await db.exec(
        `CREATE TABLE approvals (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          workflow_id TEXT,
          tool_name TEXT NOT NULL,
          tool_call_id TEXT NOT NULL DEFAULT '',
          params_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending','approved','rejected','expired')),
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          resolved_at INTEGER
        )`,
      );
      await db.run(
        `INSERT INTO sessions
          (id, kind, title, status, source_thread_ids_json, created_at, updated_at)
         VALUES ('legacy-run', 'routine_run', '旧任务', 'done', '[]', ?, ?)`,
        now,
        now,
      );
      await db.run(
        `INSERT INTO session_messages
          (id, session_id, role, content_json, created_at)
         VALUES ('legacy-msg', 'legacy-run', 'assistant', '[]', ?)`,
        now,
      );
      await db.exec("DELETE FROM schema_migrations WHERE version >= 2");

      await migrate(db);

      const session = await db.get<Record<string, unknown>>(
        "SELECT * FROM sessions WHERE id = 'legacy-run'",
      );
      const versions = (
        await db.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version")
      ).map((row) => row.version);
      const remainingLegacyTables = await db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_messages', 'event_inbox')",
      );
      const cols = async (table: string) =>
        (await db.all<{ name: string }>(`PRAGMA table_info(${table})`)).map((row) => row.name);

      return {
        session,
        versions,
        remainingLegacyTables,
        approvalsCols: await cols("approvals"),
        outboxCols: await cols("outbox"),
        runTraceCols: await cols("run_traces"),
      };
    });

    expect(outcome.session?.kind).toBe("task");
    expect(outcome.session?.source).toBe("routine_schedule");
    expect(outcome.session?.trigger_type).toBe("system");
    expect(outcome.session?.conversation_id).toBeNull();
    expect(outcome.versions).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(outcome.remainingLegacyTables).toEqual([]);
    expect(outcome.approvalsCols).toEqual(
      expect.arrayContaining(["tool_task_id", "edited_params_json", "execution_result_json"]),
    );
    expect(outcome.outboxCols).toContain("run_answer_id");
    expect(outcome.runTraceCols).toContain("steps_count");
  });

  it("rewrites stale assistant instructions and leaves other files alone", async () => {
    const typedEnv = env as unknown as Env;
    const stub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("owner"));

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();

      await db.run(
        `INSERT OR REPLACE INTO memory_files
          (path, folder, title, content_md, version, updated_by, updated_at)
         VALUES (?, 'instructions', '助手行为准则', ?, 1, 'system', ?)`,
        "instructions/instructions.md",
        staleInstructionRewrites.map(([stale]) => stale).join("\n"),
        now,
      );
      await db.run(
        `INSERT OR REPLACE INTO memory_files
          (path, folder, title, content_md, version, updated_by, updated_at)
         VALUES ('notes/hand-edited.md', 'notes', '手改', ?, 4, 'user', ?)`,
        "- 我自己写的规矩，不该被动。\n",
        now,
      );

      await db.exec("DELETE FROM schema_migrations WHERE version >= 3");
      await migrate(db);

      const read = async (path: string): Promise<{ content_md: string; version: number }> =>
        (await db.get<{ content_md: string; version: number }>(
          "SELECT content_md, version FROM memory_files WHERE path = ?",
          path,
        )) ?? { content_md: "", version: 0 };

      return {
        instructions: await read("instructions/instructions.md"),
        handEdited: await read("notes/hand-edited.md"),
      };
    });

    expect(outcome.instructions.content_md).toContain("report_result");
    expect(outcome.instructions.content_md).toContain("send_email");
    expect(outcome.instructions.content_md).not.toContain("stay_silent");
    expect(outcome.instructions.content_md).not.toContain("defer");

    expect(outcome.handEdited.content_md).toBe("- 我自己写的规矩，不该被动。\n");
    expect(outcome.handEdited.version).toBe(4);
  });
});

describe("daily briefings and diaries", () => {
  it("saves briefing preference, generates briefings, and manages diaries", async () => {
    const cookie = await login();

    await api("/api/corridor/atoms", cookie, {
      method: "POST",
      body: JSON.stringify({ content: "今天要推进毕业设计选题与开题" }),
    });

    const prefRes = await api("/api/briefings/preference", cookie, {
      method: "PUT",
      body: JSON.stringify({ preference: "只留最重要的两三件事" }),
    });
    expect(prefRes.status).toBe(200);
    expect(((await prefRes.json()) as { preference: string }).preference).toBe(
      "只留最重要的两三件事",
    );

    const genBriefing = await api("/api/briefings/generate", cookie, {
      method: "POST",
      body: JSON.stringify({ date: "2026-12-09" }),
    });
    expect(genBriefing.status).toBe(201);
    const briefingBody = (await genBriefing.json()) as {
      briefing: { date: string; sections: Array<{ tag: string; title: string }> };
    };
    expect(briefingBody.briefing.date).toBe("2026-12-09");
    expect(briefingBody.briefing.sections.length).toBeGreaterThan(0);

    const listBriefings = await api("/api/briefings", cookie);
    expect(listBriefings.status).toBe(200);
    const listData = (await listBriefings.json()) as {
      preference: string;
      items: Array<{ date: string }>;
    };
    expect(listData.preference).toBe("只留最重要的两三件事");
    expect(listData.items.some((item) => item.date === "2026-12-09")).toBe(true);

    const genDiary = await api("/api/diaries/generate", cookie, {
      method: "POST",
      body: JSON.stringify({ date: "2026-12-09" }),
    });
    expect(genDiary.status).toBe(201);
    const diaryBody = (await genDiary.json()) as {
      diary: { date: string; title: string; content_md: string };
    };
    expect(diaryBody.diary.date).toBe("2026-12-09");
    expect(diaryBody.diary.content_md.length).toBeGreaterThan(0);

    const listDiaries = await api("/api/diaries", cookie);
    expect(listDiaries.status).toBe(200);
    expect(
      ((await listDiaries.json()) as { items: Array<{ date: string }> }).items.some(
        (d) => d.date === "2026-12-09",
      ),
    ).toBe(true);

    const updatedDiary = await api("/api/diaries/2026-12-09", cookie, {
      method: "PUT",
      body: JSON.stringify({ title: "修改后的标题", content_md: "更新后的日记正文" }),
    });
    expect(updatedDiary.status).toBe(200);
    const updatedData = (await updatedDiary.json()) as { title: string; content_md: string };
    expect(updatedData.title).toBe("修改后的标题");
    expect(updatedData.content_md).toBe("更新后的日记正文");

    const readOne = await api("/api/diaries/2026-12-09", cookie);
    expect(readOne.status).toBe(200);
    expect(((await readOne.json()) as { title: string }).title).toBe("修改后的标题");
  });
});

describe("corridor zero-wakeup and handoff", () => {
  it("never creates pi_submissions or run_traces on corridor CRUD and carries handoff lineage", async () => {
    const typedEnv = env as unknown as Env;
    const isolatedStub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("corridor-zero"));

    const atom = await isolatedStub.createCorridorAtom({ content: "今天喝了两杯手冲" });
    await isolatedStub.createThreadReply(atom.id, { content: "第二杯偏酸" });
    await isolatedStub.updateCorridorAtom(atom.id, { content: "今天喝了两杯水洗耶加" });
    const listed = await isolatedStub.listCorridorAtoms({ q: "耶加" });
    expect(listed.items).toHaveLength(1);
    await isolatedStub.deleteCorridorAtom(atom.id);

    const zeroWake = await runInDurableObject(isolatedStub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const traces = await db.get<{ count: number }>("SELECT COUNT(*) AS count FROM run_traces");
      const subs = await db.get<{ count: number }>("SELECT COUNT(*) AS count FROM pi_submissions");
      return {
        traces: Number(traces?.count ?? 0),
        subs: Number(subs?.count ?? 0),
      };
    });
    expect(zeroWake.traces).toBe(0);
    expect(zeroWake.subs).toBe(0);

    const cookie = await login();
    const rootRes = await api("/api/corridor/atoms", cookie, {
      method: "POST",
      body: JSON.stringify({ content: "下周想重构个人主页" }),
    });
    const rootAtom = (await rootRes.json()) as { id: string };

    const handoffRes = await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify({
        text: "帮我拆成几步",
        handoff_root_ids: [rootAtom.id],
        client_event_id: crypto.randomUUID(),
      }),
    });
    expect(handoffRes.status).toBe(202);

    const replyMsg = await waitForMessage(
      cookie,
      (message) =>
        message.lineage.trigger_type === "corridor_handoff" &&
        message.parts.some(
          (part) => part.type === "text" && (part.text ?? "").includes("已收到你从回廊移交的线索"),
        ),
    );
    expect(replyMsg.lineage.trigger_source).toBe("handoff");

    const stillAvailable = await api(`/api/corridor/atoms/${rootAtom.id}/replies`, cookie);
    expect(stillAvailable.status).toBe(200);
  });
});

describe("chat idempotency and silent vs spoken report_result", () => {
  it("deduplicates client_event_id and respects silent report_result", async () => {
    const cookie = await login();
    const before = await readHistory(cookie);
    const clientId = crypto.randomUUID();
    const payload = {
      text: `幂等消息-${clientId.slice(0, 8)}`,
      client_event_id: clientId,
    };

    const first = await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const second = await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const firstBody = (await first.json()) as { event_id: string };
    const secondBody = (await second.json()) as { event_id: string };
    expect(secondBody.event_id).toBe(firstBody.event_id);

    await waitForMessage(cookie, (message) =>
      message.parts.some((part) => (part.text ?? "").includes(payload.text)),
    );

    const afterSpoken = await readHistory(cookie);
    expect(afterSpoken.user_messages.filter((item) => item.content === payload.text)).toHaveLength(
      1,
    );

    const beforeSilentOutboxCount = afterSpoken.messages.length;
    const silentSummary = `静默结论-${crypto.randomUUID().slice(0, 8)}`;
    const silentClientId = crypto.randomUUID();
    const silentRes = await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify({
        text: `[mock]${JSON.stringify({ report: { kind: "success", summary: silentSummary } })}`,
        client_event_id: silentClientId,
      }),
    });
    expect(silentRes.status).toBe(202);

    await waitFor(async () => {
      const overview = (await (
        await api("/api/inspector/overview", cookie)
      ).json()) as InspectorOverviewPayload;
      return (
        overview.run_traces.some((trace) => trace.outcome === "silent") &&
        overview.inbox_recent.some((item) => item.status === "done")
      );
    });
    const afterSilent = await readHistory(cookie);
    expect(afterSilent.messages.length).toBe(beforeSilentOutboxCount);
    expect(before.messages.length).toBeLessThanOrEqual(afterSpoken.messages.length);
  });
});

describe("send_email HITL approval flow", () => {
  it("survives DO eviction idempotently, supports edited approve, replay 409, and reject", async () => {
    const cookie = await login();
    const typedEnv = env as unknown as Env;
    const ownerStub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("owner"));

    const sendEmailPrompt = (to: string, subject: string, body: string) =>
      `[mock]${JSON.stringify({
        tools: [{ tool: "send_email", args: { to, subject, body } }],
        report: {
          kind: "success",
          summary: "邮件动作结束",
          user_facing_message: `邮件处理完成：${subject}`,
        },
      })}`;

    const beforeHistory = await readHistory(cookie);
    const knownMsgIds = new Set(beforeHistory.messages.map((m) => m.id));

    const firstReq = await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify({
        text: sendEmailPrompt("orig@example.com", "原始主题", "原始正文"),
        client_event_id: crypto.randomUUID(),
      }),
    });
    expect(firstReq.status).toBe(202);

    let approvalId = "";
    await waitFor(async () => {
      const history = await readHistory(cookie);
      const card = history.messages
        .filter((m) => !knownMsgIds.has(m.id))
        .flatMap((m) => m.parts)
        .find((part) => part.type === "approval_request" && part.approval_id);
      if (card?.approval_id) {
        approvalId = card.approval_id;
        return true;
      }
      return false;
    });

    await waitFor(async () => {
      const overview = (await (
        await api("/api/inspector/overview", cookie)
      ).json()) as InspectorOverviewPayload;
      return (overview.sleeping_tasks ?? []).some((task) => task.status === "sleeping");
    });

    await evictDurableObject(ownerStub);

    let postEvictionOverview!: InspectorOverviewPayload;
    await waitFor(async () => {
      postEvictionOverview = (await (
        await api("/api/inspector/overview", cookie)
      ).json()) as InspectorOverviewPayload;
      return (postEvictionOverview.sleeping_tasks ?? []).some((t) => t.status === "sleeping");
    });
    expect(postEvictionOverview.pending_approvals.filter((a) => a.id === approvalId)).toHaveLength(
      1,
    );
    expect((postEvictionOverview.sleeping_tasks ?? []).some((t) => t.status === "sleeping")).toBe(
      true,
    );

    const postEvictionHistory = await readHistory(cookie);
    expect(
      postEvictionHistory.messages
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "approval_request" && p.approval_id === approvalId),
    ).toHaveLength(1);

    const approved = await api(`/api/approvals/${approvalId}/resolve`, cookie, {
      method: "POST",
      body: JSON.stringify({
        decision: "approve",
        edited_params: { to: "edited@example.com", subject: "修改后主题", body: "修改后正文" },
      }),
    });
    expect(approved.status).toBe(202);

    await waitForMessage(
      cookie,
      (message) =>
        !knownMsgIds.has(message.id) &&
        message.parts.some((p) => (p.text ?? "").includes("邮件处理完成：原始主题")),
    );

    const dbApproval = await runInDurableObject(ownerStub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      return db.get<{
        status: string;
        edited_params_json: string | null;
        execution_result_json: string | null;
      }>(
        "SELECT status, edited_params_json, execution_result_json FROM approvals WHERE id = ?",
        approvalId,
      );
    });
    expect(dbApproval?.status).toBe("approved");
    expect(dbApproval?.edited_params_json).toContain("edited@example.com");
    expect(dbApproval?.execution_result_json).toContain("修改后主题");

    const replay = await api(`/api/approvals/${approvalId}/resolve`, cookie, {
      method: "POST",
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(replay.status).toBe(409);

    // Reject path
    const beforeReject = await readHistory(cookie);
    const knownBeforeReject = new Set(beforeReject.messages.map((m) => m.id));
    await api("/api/chat/send", cookie, {
      method: "POST",
      body: JSON.stringify({
        text: sendEmailPrompt("reject@example.com", "待拒绝主题", "待拒绝正文"),
        client_event_id: crypto.randomUUID(),
      }),
    });

    let rejectApprovalId = "";
    await waitFor(async () => {
      const history = await readHistory(cookie);
      const card = history.messages
        .filter((m) => !knownBeforeReject.has(m.id))
        .flatMap((m) => m.parts)
        .find((part) => part.type === "approval_request" && part.approval_id);
      if (card?.approval_id) {
        rejectApprovalId = card.approval_id;
        return true;
      }
      return false;
    });

    const rejected = await api(`/api/approvals/${rejectApprovalId}/resolve`, cookie, {
      method: "POST",
      body: JSON.stringify({ decision: "reject" }),
    });
    expect(rejected.status).toBe(202);

    await waitForMessage(
      cookie,
      (message) =>
        !knownBeforeReject.has(message.id) &&
        message.parts.some((p) => (p.text ?? "").includes("邮件处理完成：待拒绝主题")),
    );

    const rejectedRow = await runInDurableObject(ownerStub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      return db.get<{ status: string; execution_result_json: string | null }>(
        "SELECT status, execution_result_json FROM approvals WHERE id = ?",
        rejectApprovalId,
      );
    });
    expect(rejectedRow?.status).toBe("rejected");
    expect(rejectedRow?.execution_result_json).toBeNull();
  });

  it("keeps record.state.status as sleeping across 48h clock jump until alarm fires expiry", async () => {
    const typedEnv = env as unknown as Env;
    const expiryStub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("approval-expiry"));

    await expiryStub.sendChat({
      text: `[mock]${JSON.stringify({
        tools: [
          {
            tool: "send_email",
            args: { to: "expire@example.com", subject: "会过期的邮件", body: "正文" },
          },
        ],
        report: {
          kind: "partial",
          summary: "审批过期未发送",
          user_facing_message: "邮件审批已过期，没有发出。",
        },
      })}`,
      client_event_id: crypto.randomUUID(),
    });

    let approvalId = "";
    await waitFor(async () => {
      const overview = (await expiryStub.inspectorOverview(
        20,
      )) as unknown as InspectorOverviewPayload;
      const pending = overview.pending_approvals[0];
      const sleeping = (overview.sleeping_tasks ?? []).some((t) => t.status === "sleeping");
      if (pending && sleeping) {
        approvalId = pending.id;
        return true;
      }
      return false;
    });

    await expiryStub.advanceClock(48 * 60 * 60 * 1000 + 10_000);

    // Before alarm()/resume() wakes it, sleeping status must still read "sleeping" (record.state.status).
    const beforeAlarm = (await expiryStub.inspectorOverview(
      20,
    )) as unknown as InspectorOverviewPayload;
    expect((beforeAlarm.sleeping_tasks ?? []).some((t) => t.status === "sleeping")).toBe(true);

    const ranAlarm = await runDurableObjectAlarm(expiryStub);
    expect(ranAlarm).toBe(true);

    await waitFor(async () => {
      const overview = (await expiryStub.inspectorOverview(
        20,
      )) as unknown as InspectorOverviewPayload;
      return (
        overview.stats.pending_approvals === 0 &&
        (overview.sleeping_tasks ?? []).length === 0 &&
        overview.outbox_recent.some((msg) =>
          msg.parts.some(
            (part) =>
              part.type === "text" && (part.text ?? "").includes("邮件审批已过期，没有发出"),
          ),
        )
      );
    });

    const row = await runInDurableObject(expiryStub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      return db.get<{ status: string; execution_result_json: string | null }>(
        "SELECT status, execution_result_json FROM approvals WHERE id = ?",
        approvalId,
      );
    });
    expect(row?.status).toBe("expired");
    expect(row?.execution_result_json).toBeNull();
  });
});

describe("merged alarm, task controls, and shared SerialQueue concurrency", () => {
  it("runs follow-up timers, recurring routines, and one-shot routines in a single alarm", async () => {
    const typedEnv = env as unknown as Env;
    const alarmStub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("alarm-merged"));

    await alarmStub.createRoutineItem({
      title: "每分钟例程",
      prompt: `[mock]${JSON.stringify({ report: { kind: "success", summary: "每分钟完成" } })}`,
      cron_expr: "* * * * *",
    });
    await runInDurableObject(alarmStub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      await db.run(
        `INSERT INTO routines
          (id, title, prompt, crons_json, times_json, timezone, status, once, next_run_at, created_at, updated_at)
         VALUES ('rt_once', '一次性例程', '一次性提醒', '["* * * * *"]', '[]', 'Asia/Shanghai', 'active', 1, ?, ?, ?)`,
        now + 5_000,
        now,
        now,
      );
      await db.run(
        `INSERT INTO timers
          (id, kind, session_id, routine_id, due_at, status, note, payload_json, created_at, updated_at)
         VALUES ('tm_follow', 'follow_up', 'main', NULL, ?, 'pending', '核查喝水', '{}', ?, ?)`,
        now + 5_000,
        now,
        now,
      );
    });

    await alarmStub.advanceClock(120_000);
    const ran = await runDurableObjectAlarm(alarmStub);
    expect(ran).toBe(true);

    await waitFor(async () => {
      const tasks = await alarmStub.listTaskItems({});
      const followUp = tasks.find((t) => t.source === "follow_up_timer");
      const routinesDone = tasks.filter((t) => t.source === "routine_schedule");
      return Boolean(
        followUp?.status === "done" &&
        routinesDone.length >= 2 &&
        routinesDone.every((t) => t.status === "done"),
      );
    });

    const routines = await alarmStub.listRoutineItems();
    const repeating = routines.find((r) => r.title === "每分钟例程");
    const once = routines.find((r) => r.id === "rt_once");
    expect(repeating?.status).toBe("active");
    expect(once?.status).toBe("ended");
  });

  it("supports replying to and cancelling a waiting background task", async () => {
    const cookie = await login();
    const created = await api("/api/tasks", cookie, {
      method: "POST",
      body: JSON.stringify({
        title: "待审批任务",
        prompt: `[mock]${JSON.stringify({
          tools: [
            {
              tool: "send_email",
              args: { to: "task@example.com", subject: "任务发信", body: "内容" },
            },
          ],
          report: { kind: "success", summary: "发信完成" },
        })}`,
      }),
    });
    expect(created.status).toBe(201);
    const task = (await created.json()) as TaskRow;

    await waitFor(async () => {
      const res = await api(`/api/tasks/${task.id}`, cookie);
      const data = (await res.json()) as { task: TaskRow };
      return data.task.status === "waiting_approval";
    });

    const cancelRes = await api(`/api/tasks/${task.id}/cancel`, cookie, { method: "POST" });
    expect(cancelRes.status).toBe(200);

    const afterCancel = (await (await api(`/api/tasks/${task.id}`, cookie)).json()) as {
      task: TaskRow;
    };
    expect(afterCancel.task.status).toBe("cancelled");

    const doneTaskRes = await api("/api/tasks", cookie, {
      method: "POST",
      body: JSON.stringify({ title: "可追问任务", prompt: "第一轮任务" }),
    });
    const doneTask = (await doneTaskRes.json()) as TaskRow;
    await waitFor(async () => {
      const res = await api(`/api/tasks/${doneTask.id}`, cookie);
      const data = (await res.json()) as { task: TaskRow };
      return data.task.status === "done";
    });

    const replyRes = await api(`/api/tasks/${doneTask.id}/reply`, cookie, {
      method: "POST",
      body: JSON.stringify({ text: "继续补充第二轮" }),
    });
    expect(replyRes.status).toBe(202);

    await waitFor(async () => {
      const res = await api(`/api/tasks/${doneTask.id}`, cookie);
      const data = (await res.json()) as { user_messages: Array<{ content: string }> };
      return data.user_messages.some((m) => m.content === "继续补充第二轮");
    });
  });

  it("serializes business transactions and rollback alongside Harness work on one DurableObjectSqliteDatabase", async () => {
    const typedEnv = env as unknown as Env;
    const concStub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("serial-queue"));

    const [chatRes, txOutcome] = await Promise.all([
      concStub.sendChat({ text: "并发写入测试", client_event_id: crypto.randomUUID() }),
      runInDurableObject(concStub, async (instance, state) => {
        await instance.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);

        await Promise.all([
          db.transaction(async (tx) => {
            await tx.run(
              `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('conc_ok', 'yes', ?)`,
              Date.now(),
            );
          }),
          db
            .transaction(async (tx) => {
              await tx.run(
                `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('conc_rollback', 'bad', ?)`,
                Date.now(),
              );
              throw new Error("intentional rollback");
            })
            .catch(() => undefined),
        ]);

        const ok = await db.get<{ value: string }>(
          "SELECT value FROM settings WHERE key = 'conc_ok'",
        );
        const rolled = await db.get<{ value: string }>(
          "SELECT value FROM settings WHERE key = 'conc_rollback'",
        );
        return { ok: ok?.value ?? null, rolled: rolled?.value ?? null };
      }),
    ]);

    expect(chatRes.accepted).toBe(true);
    expect(txOutcome.ok).toBe("yes");
    expect(txOutcome.rolled).toBeNull();
  });
});
