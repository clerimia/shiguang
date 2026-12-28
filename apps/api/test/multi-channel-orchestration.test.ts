import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  chatHistoryResponseSchema,
  chatSearchResponseSchema,
  taskDetailSchema,
  type OutboxMessage,
} from "@shiguang/shared";
import {
  ALL_SHIGUANG_TOOL_NAMES,
  createShiguangExtension,
  toolsForSet,
  type ShiguangHost,
} from "../src/agent/pi-extension";
import { TOOL_SETS, profileForEffort } from "../src/agent/profile";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";

const bindings = env as unknown as Env;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const pollUntil = async <T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 10_000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null && value !== undefined) return value;
    await sleep(60);
  }
  throw new Error("Timed out waiting for condition");
};

const login = async (): Promise<string> => {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: bindings.APP_PASSCODE }),
    },
    bindings,
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

const api = async (
  cookie: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
) =>
  app.request(
    path,
    {
      method: options.method ?? "GET",
      headers: {
        cookie,
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    },
    bindings,
  );

beforeEach(async () => {
  await reset();
});

describe("RFC-0004 multi-channel orchestration & tool stripping", () => {
  it("enforces hard tool stripping (no machine_* on root, no task_* on worker, 5+5 tools)", () => {
    const rootTools = TOOL_SETS.channel_root;
    const workerTools = TOOL_SETS.task;

    // Root session owns task_* + schedule_*, MUST NOT mount machine_*.
    for (const tool of ["task_start", "task_list", "task_get", "task_update", "task_cancel"]) {
      expect(rootTools).toContain(tool);
      expect(workerTools).not.toContain(tool);
    }
    for (const tool of ["machine_list", "machine_read", "machine_write", "machine_exec"]) {
      expect(rootTools).not.toContain(tool);
      expect(workerTools).toContain(tool);
    }
    // Schedule 5-tool suite is shared by both root and worker.
    for (const tool of [
      "schedule_list",
      "schedule_get",
      "schedule_create",
      "schedule_update",
      "schedule_remove",
    ]) {
      expect(rootTools).toContain(tool);
      expect(workerTools).toContain(tool);
    }

    // Legacy tools are removed.
    for (const old of ["set_follow_up", "create_task", "create_routine", "list_tasks"]) {
      expect(ALL_SHIGUANG_TOOL_NAMES).not.toContain(old);
    }

    // toolsForSet hides machine_* when machine is offline.
    const fakeTools = workerTools.map((name) => ({ name }));
    const offline = toolsForSet("task", fakeTools as never, { machineOnline: false });
    expect(offline.some((t) => t.name.startsWith("machine_"))).toBe(false);
    const online = toolsForSet("task", fakeTools as never, { machineOnline: true });
    expect(online.some((t) => t.name === "machine_exec")).toBe(true);

    // Effort mapping.
    expect(profileForEffort("low")).toMatchObject({
      model_tier: "fast",
      cost_tier: "economy",
      tool_set: "task",
    });
    expect(profileForEffort("medium")).toMatchObject({
      model_tier: "balanced",
      cost_tier: "standard",
      tool_set: "task",
    });
    expect(profileForEffort("high")).toMatchObject({
      model_tier: "deep",
      cost_tier: "premium",
      tool_set: "task",
    });
  });

  it("passes exact versions to task_update and rejects duplicate references before steering", async () => {
    const received: Parameters<ShiguangHost["updateTask"]>[1][] = [];
    const host: Pick<ShiguangHost, "updateTask"> = {
      updateTask: async (_id, input) => {
        received.push(input);
        return {
          ok: true,
          status: "running",
          mode: "steered",
          note: "ok",
          runId: "run",
          submissionId: 1,
        };
      },
    };
    const tools = createShiguangExtension(host as ShiguangHost).tools!;
    const tool = toolsForSet("channel_root", tools).find((item) => item.name === "task_update")!;
    const api = {
      snapshot: async () => ({ kind: "channel_root", targetChannel: "web" }),
    } as unknown as ToolExecutionApi;
    const refs = [1, 2].map((version) => ({ artifact_id: "art_test", version }));
    const steer = (prior_artifact_refs: typeof refs) =>
      tool.execute(
        { task_id: "task", message: "比较两版", prior_artifact_refs },
        api,
        BACKGROUND_CONTEXT,
      );
    expect(await steer([...refs, refs[0]!])).toMatchObject({ isError: true });
    expect(received).toEqual([]);
    await steer(refs);
    expect(received).toEqual([
      {
        message: "比较两版",
        strategy: "steer",
        callerChannel: "web",
        priorArtifactRefs: refs,
      },
    ]);
  });

  it("isolates web and feishu root chats while sharing Memory, Artifacts, and Tasks", async () => {
    const cookie = await login();
    const hub = getHub(bindings);

    const published = await hub.publishArtifact({
      title: "会话引用",
      type: "document",
      content_text: "v1",
    });
    const refs = [{ artifact_id: published.artifact.id, version: published.revision.version }];
    await hub.sendChat({ text: "只在 Web 出现的专属话题", channel: "web", artifact_refs: refs });
    await hub.sendChat({ text: "只在飞书出现的私聊话题", channel: "feishu" });

    const webHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=web")).json(),
    );
    const feishuHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=feishu")).json(),
    );

    expect(webHistory.user_messages.map((m) => m.content)).toContain("只在 Web 出现的专属话题");
    expect(
      webHistory.user_messages.find((m) => m.content === "只在 Web 出现的专属话题")
        ?.referenced_artifact_refs,
    ).toEqual(refs);
    expect(feishuHistory.user_messages.flatMap((m) => m.referenced_artifact_refs ?? [])).toEqual(
      [],
    );
    expect(webHistory.user_messages.map((m) => m.content)).not.toContain("只在飞书出现的私聊话题");
    expect(feishuHistory.user_messages.map((m) => m.content)).toContain("只在飞书出现的私聊话题");
    expect(feishuHistory.user_messages.map((m) => m.content)).not.toContain(
      "只在 Web 出现的专属话题",
    );

    const webSearch = chatSearchResponseSchema.parse(
      await (await api(cookie, "/api/chat/search?q=飞书&channel=web")).json(),
    );
    const feishuSearch = chatSearchResponseSchema.parse(
      await (await api(cookie, "/api/chat/search?q=飞书&channel=feishu")).json(),
    );
    expect(webSearch.items).toHaveLength(0);
    expect(feishuSearch.items.length).toBeGreaterThan(0);

    // Distinct rows in channel_roots.
    const roots = await runInDurableObject(hub, async (_instance, state) => {
      return state.storage.sql
        .exec(`SELECT channel, conversation_id FROM channel_roots ORDER BY channel`)
        .toArray();
    });
    expect(roots).toHaveLength(2);
    expect(roots[0]?.conversation_id).not.toBe(roots[1]?.conversation_id);

    // Shared tasks created from either channel are globally visible.
    const created = await (
      await api(cookie, "/api/tasks", {
        method: "POST",
        body: {
          kind: "one_off",
          title: "全局共享任务",
          prompt: "整理资料",
          target_channel: "feishu",
          effort: "high",
          source_artifact_refs: refs,
        },
      })
    ).json<{ id: string; target_channel: string; effort: string }>();
    expect(created.target_channel).toBe("feishu");
    expect(created.effort).toBe("high");
    const detail = taskDetailSchema.parse(
      await (await api(cookie, "/api/tasks/" + created.id)).json(),
    );
    expect(detail.task.source_artifact_refs).toEqual(refs);
    expect(detail.runs[0]?.prior_artifact_refs).toEqual(refs);
    expect(detail.runs[0]?.artifact_refs).toEqual([]);
    expect(detail.artifacts).toEqual([]);

    const tasksList = await (
      await api(cookie, "/api/tasks")
    ).json<{
      tasks: Array<{ id: string }>;
    }>();
    expect(tasksList.tasks.map((t) => t.id)).toContain(created.id);
  });

  it("removes legacy /api/tasks/routine-setup* routes", async () => {
    const cookie = await login();
    expect((await api(cookie, "/api/tasks/routine-setup")).status).toBe(404);
    expect(
      (await api(cookie, "/api/tasks/routine-setup", { method: "POST", body: { request: "每天" } }))
        .status,
    ).toBe(404);
  });

  it("delivers active task completion callback via TaskCallbackEntry without fake user bubbles", async () => {
    const cookie = await login();
    const directive = JSON.stringify({
      report: {
        kind: "success",
        summary: "竞品价格表已整理",
        user_facing_message: "竞品价格调研完成，已汇总。",
      },
    });
    const created = await (
      await api(cookie, "/api/tasks", {
        method: "POST",
        body: {
          kind: "one_off",
          title: "竞品调研",
          prompt: `[mock]${directive}`,
          target_channel: "web",
        },
      })
    ).json<{ id: string }>();

    // Wait for child task completion AND root callback reply.
    const detail = await pollUntil(async () => {
      const d = taskDetailSchema.parse(
        await (await api(cookie, `/api/tasks/${created.id}`)).json(),
      );
      return d.task.status === "done" ? d : null;
    });
    expect(detail.task.status).toBe("done");

    const callbackMarked = await pollUntil(async () => {
      const hub = getHub(bindings);
      return runInDurableObject(hub, async (_instance, state) => {
        const rows = state.storage.sql
          .exec(`SELECT callback_delivered FROM task_runs WHERE task_id = ?`, created.id)
          .toArray();
        return Number(rows[0]?.callback_delivered ?? 0) === 1 ? true : null;
      });
    });
    expect(callbackMarked).toBe(true);

    // Callback MUST NOT show up as a user chat bubble.
    const webHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=web")).json(),
    );
    expect(webHistory.user_messages.some((m) => m.content.includes("后台任务回执"))).toBe(false);
  });

  it("keeps question cards non-blocking in waiting state and supports done one-off reopen", async () => {
    const cookie = await login();
    const questionDirective = JSON.stringify({
      report: {
        kind: "partial",
        summary: "需要确认输出格式",
        question: {
          text: "你希望导出 Markdown 还是 CSV？",
          options: ["Markdown", "CSV"],
        },
      },
    });
    const created = await (
      await api(cookie, "/api/tasks", {
        method: "POST",
        body: {
          kind: "one_off",
          title: "格式确认任务",
          prompt: `[mock]${questionDirective}`,
          target_channel: "web",
        },
      })
    ).json<{ id: string }>();

    // Task transitions to `waiting` (not `done`).
    const waitingDetail = await pollUntil(async () => {
      const d = taskDetailSchema.parse(
        await (await api(cookie, `/api/tasks/${created.id}`)).json(),
      );
      return d.task.status === "waiting" ? d : null;
    });
    expect(waitingDetail.task.status).toBe("waiting");

    // Question card is projected to BOTH chat:web and task:<id> with task_id attached.
    const chatQuestion = await pollUntil<OutboxMessage>(async () => {
      const h = chatHistoryResponseSchema.parse(
        await (await api(cookie, "/api/chat/history?channel=web")).json(),
      );
      return h.messages.find((m) =>
        m.parts.some((p) => p.type === "question" && p.task_id === created.id),
      );
    });
    expect(chatQuestion.parts.some((p) => p.type === "question" && p.task_id === created.id)).toBe(
      true,
    );

    // Replying directly to the child task resumes it without creating a web root user bubble.
    const finishDirective = JSON.stringify({
      report: {
        kind: "success",
        summary: "已按 Markdown 格式导出",
        user_facing_message: "完成啦。",
      },
    });
    const replyRes = await api(cookie, `/api/tasks/${created.id}/reply`, {
      method: "POST",
      body: { text: `[mock]${finishDirective}`, strategy: "steer" },
    });
    expect(replyRes.status).toBe(202);

    const doneDetail = await pollUntil(async () => {
      const d = taskDetailSchema.parse(
        await (await api(cookie, `/api/tasks/${created.id}`)).json(),
      );
      return d.task.status === "done" ? d : null;
    });
    expect(doneDetail.task.status).toBe("done");
    const firstRunId = doneDetail.runs[0]!.id;
    const firstConvId = doneDetail.runs[0]!.conversation_id;

    // Reopening a done one-off task reuses the exact same run & Conversation.
    const reopenRes = await api(cookie, `/api/tasks/${created.id}/reply`, {
      method: "POST",
      body: { text: `[mock]${finishDirective}`, strategy: "enqueue" },
    });
    expect(reopenRes.status).toBe(202);

    const reopenedDetail = await pollUntil(async () => {
      const d = taskDetailSchema.parse(
        await (await api(cookie, `/api/tasks/${created.id}`)).json(),
      );
      return d.task.status === "done" && d.user_messages.length >= 3 ? d : null;
    });
    expect(reopenedDetail.runs[0]!.id).toBe(firstRunId);
    expect(reopenedDetail.runs[0]!.conversation_id).toBe(firstConvId);

    // Web root session never received the direct child task reply as a user message.
    const webHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=web")).json(),
    );
    expect(webHistory.user_messages).toHaveLength(0);
  });
});
