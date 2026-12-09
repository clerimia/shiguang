import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getHub } from "../src/durable/user-hub";
import { migrate, staleInstructionRewrites } from "../src/durable/schema";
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

describe("dreaming commit", () => {
  it("skips files that changed while the reflection was running", async () => {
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

    const result = await hub.dreamingCommit("dreaming_test", {
      files: [{ path: "notes/dreaming.md", content_md: "# 整理\n\n夜间改写" }],
      deletes: [],
      briefing: null,
      base_versions: { "notes/dreaming.md": file.version },
    });

    expect(result.conflicts).toContain("notes/dreaming.md");
    expect(result.changed).toBe(0);

    const current = (await (
      await api("/api/memories/file?path=notes/dreaming.md", cookie)
    ).json()) as { content_md: string };
    expect(current.content_md).toContain("用户改过的版本");
  });
});

describe("schema migration", () => {
  it("upgrades a v1 database that already holds sessions and messages", async () => {
    const typedEnv = env as unknown as Env;
    const stub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("legacy-v1"));

    const outcome = await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const now = Date.now();

      // Rebuild the pre-v2 shape of the tables migration 2 rewrites.
      for (const table of ["session_messages", "sessions", "outbox", "routines", "run_traces"]) {
        sql.exec(`DROP TABLE ${table}`);
      }
      sql.exec(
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
      sql.exec(
        `CREATE TABLE session_messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','step','system')),
          step_name TEXT,
          content_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`,
      );
      sql.exec(
        `CREATE TABLE outbox (
          id TEXT PRIMARY KEY,
          target_channel TEXT NOT NULL,
          render_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          dispatch_status TEXT NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN ('pending','sent')),
          created_at INTEGER NOT NULL
        )`,
      );
      sql.exec(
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
      sql.exec(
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
      sql.exec(
        `INSERT INTO sessions
          (id, kind, title, status, source_thread_ids_json, created_at, updated_at)
         VALUES ('legacy-run', 'routine_run', '旧任务', 'done', '[]', ?, ?)`,
        now,
        now,
      );
      sql.exec(
        `INSERT INTO session_messages
          (id, session_id, role, content_json, created_at)
         VALUES ('legacy-msg', 'legacy-run', 'assistant', '[]', ?)`,
        now,
      );
      sql.exec("DELETE FROM schema_migrations WHERE version >= 2");

      migrate(sql);

      const session = sql
        .exec<Record<string, SqlStorageValue>>("SELECT * FROM sessions WHERE id = 'legacy-run'")
        .toArray()[0];
      const messages = sql
        .exec<{ session_id: string } & Record<string, SqlStorageValue>>(
          "SELECT session_id FROM session_messages WHERE id = 'legacy-msg'",
        )
        .toArray();
      const versions = sql
        .exec<{ version: number } & Record<string, SqlStorageValue>>(
          "SELECT version FROM schema_migrations ORDER BY version",
        )
        .toArray()
        .map((row) => row.version);
      const foreignKeyTarget = sql
        .exec<{ table: string } & Record<string, SqlStorageValue>>(
          "PRAGMA foreign_key_list(session_messages)",
        )
        .toArray()[0]?.table;

      return { session, messages, versions, foreignKeyTarget };
    });

    expect(outcome.session?.kind).toBe("task");
    expect(outcome.session?.source).toBe("routine_schedule");
    expect(outcome.session?.trigger_type).toBe("system");
    expect(outcome.messages).toHaveLength(1);
    expect(outcome.messages[0]?.session_id).toBe("legacy-run");
    expect(outcome.versions).toEqual([1, 2, 3, 4]);
    expect(outcome.foreignKeyTarget).toBe("sessions");
  });

  it("rewrites stale assistant instructions and leaves other files alone", async () => {
    const typedEnv = env as unknown as Env;
    const stub = typedEnv.USER_HUB.get(typedEnv.USER_HUB.idFromName("owner"));

    const outcome = await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const now = Date.now();

      sql.exec(
        `INSERT OR REPLACE INTO memory_files
          (path, folder, title, content_md, version, updated_by, updated_at)
         VALUES (?, 'instructions', '助手行为准则', ?, 1, 'system', ?)`,
        "instructions/instructions.md",
        staleInstructionRewrites.map(([stale]) => stale).join("\n"),
        now,
      );
      sql.exec(
        `INSERT OR REPLACE INTO memory_files
          (path, folder, title, content_md, version, updated_by, updated_at)
         VALUES ('notes/hand-edited.md', 'notes', '手改', ?, 4, 'user', ?)`,
        "- 我自己写的规矩，不该被动。\n",
        now,
      );

      sql.exec("DELETE FROM schema_migrations WHERE version >= 3");
      migrate(sql);

      const read = (path: string): { content_md: string; version: number } =>
        sql
          .exec<{ content_md: string; version: number } & Record<string, SqlStorageValue>>(
            "SELECT content_md, version FROM memory_files WHERE path = ?",
            path,
          )
          .toArray()[0] ?? { content_md: "", version: 0 };

      return {
        instructions: read("instructions/instructions.md"),
        handEdited: read("notes/hand-edited.md"),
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
    expect(((await prefRes.json()) as { preference: string }).preference).toBe("只留最重要的两三件事");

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
