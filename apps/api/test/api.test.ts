import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  artifactDetailSchema,
  bootstrapSchema,
  briefingListResponseSchema,
  chatHistoryResponseSchema,
  companionDiarySchema,
  inspectorOverviewSchema,
  machineInstallationSchema,
  machineTokenRotateResponseSchema,
  memoryTreeSchema,
  settingsOverviewSchema,
  momentSchema,
  taskDetailSchema,
  type OutboxMessage,
} from "@shiguang/shared";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { buildProfileMarkdown } from "@shiguang/shared/profile";

const bindings = env as unknown as Env;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const pollUntil = async <T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 8_000,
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
) => {
  return app.request(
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
};

beforeEach(async () => {
  await reset();
});

describe("ShiGuang single-user API (Phases 1–4)", () => {
  it("authenticates single user, completes onboarding, and revokes session on logout", async () => {
    const configRes = await app.request("/api/auth/config", {}, bindings);
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toMatchObject({ auth_mode: "passcode", configured: true });

    const unauth = await app.request("/api/bootstrap", {}, bindings);
    expect(unauth.status).toBe(401);

    const cookie = await login();
    const bootRes = await api(cookie, "/api/bootstrap");
    expect(bootRes.status).toBe(200);
    const boot = bootstrapSchema.parse(await bootRes.json());
    expect(boot.needs_onboarding).toBe(true);
    expect(boot.onboarding_status).toBe("pending");

    const onboardRes = await api(cookie, "/api/onboarding/complete", {
      method: "POST",
      body: {
        action: "complete",
        user_display_name: "林深",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "0" },
        profile: {
          mode: "initialize",
          expected_version: 1,
          content_md: buildProfileMarkdown({ introduction: "", interests: ["AI", "阅读"] }),
        },
      },
    });
    expect(onboardRes.status).toBe(200);
    const after = bootstrapSchema.parse(await onboardRes.json());
    expect(after.needs_onboarding).toBe(false);
    expect(after.onboarding_status).toBe("completed");
    expect(after.owner.display_name).toBe("林深");
    expect(after.bot.name).toBe("拾光");

    // Logout revokes session_version immediately.
    const logoutRes = await api(cookie, "/api/auth/logout", { method: "POST" });
    expect(logoutRes.status).toBe(200);
    const revoked = await api(cookie, "/api/bootstrap");
    expect(revoked.status).toBe(401);
  });

  it("rejects removed fields and malformed references before any mutation", async () => {
    const cookie = await login();
    const task = { title: "测试", prompt: "测试" };
    const ref = { artifact_id: "art_test", version: 1 };
    const cases: [string, string, unknown][] = [
      ["POST", "/api/onboarding/complete", { bot_name: "旧请求", user_display_name: "测试" }],
      ["POST", "/api/onboarding/complete", { action: "skip", quiet_mode: true }],
      [
        "POST",
        "/api/onboarding/complete",
        {
          action: "complete",
          user_display_name: "测试",
          bot_name: "助手",
          avatar: { kind: "preset", id: "0" },
          profile: { mode: "preserve", focus_areas: [] },
        },
      ],
      ["PUT", "/api/settings/general", { bot_name: "旧请求", quiet_mode: true }],
      ["PUT", "/api/settings/general", { focus_areas: [] }],
      ["PUT", "/api/bot", { quiet_mode: false }],
      ["PUT", "/api/bot", { focus_areas: [] }],
      ["PUT", "/api/profile", { focus_areas: [] }],
      ["POST", "/api/chat/send", { text: "测试", artifact_ids: ["art_test"] }],
      ["POST", "/api/chat/send", { artifact_refs: [ref, ref] }],
      ["POST", "/api/tasks", { ...task, source_artifact_ids: ["art_test"] }],
      ["PATCH", "/api/tasks/old", { source_artifact_ids: [] }],
      ["POST", "/api/tasks/old/reply", { text: "测试", source_artifact_ids: [] }],
      [
        "POST",
        "/api/tasks/old/reply",
        { text: "测试", source_artifact_refs: [{ artifact_id: "art_test" }] },
      ],
      [
        "POST",
        "/api/artifacts",
        { title: "旧修订", type: "document", artifact_id: "art_test", content_text: "test" },
      ],
    ];
    for (const [method, path, body] of cases) {
      const response = await api(cookie, path, { method, body });
      expect(response.status, method + " " + path).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
    const history = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history")).json(),
    );
    expect(history.user_messages).toEqual([]);
  });

  it("accepts only the bare skip action and preserves the initial profile", async () => {
    const cookie = await login();
    const hub = getHub(bindings);
    const before = await hub.memoryFile("PROFILE.md");
    const response = await api(cookie, "/api/onboarding/complete", {
      method: "POST",
      body: { action: "skip" },
    });
    expect(response.status).toBe(200);
    expect(bootstrapSchema.parse(await response.json())).toMatchObject({
      needs_onboarding: false,
      onboarding_status: "skipped",
    });
    expect(await hub.memoryFile("PROFILE.md")).toEqual(before);
  });

  it("keeps Moments independent through thread membership, edit, search and deletion without triggering AI", async () => {
    const cookie = await login();
    const createdRes = await api(cookie, "/api/moments", {
      method: "POST",
      body: {
        content: "今天在咖啡店想到一个新的产品构思",
        thread_title: "产品构思",
        happened_at: "2026-10-01T08:00:00Z",
      },
    });
    expect(createdRes.status).toBe(201);
    const entry = momentSchema.parse(await createdRes.json());
    expect(entry.thread_moment_count).toBe(1);

    // Pure recording must NOT trigger any AI run or outbox reply.
    const history = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history")).json(),
    );
    expect(history.messages).toHaveLength(0);

    const second = momentSchema.parse(
      await (
        await api(cookie, "/api/moments", {
          method: "POST",
          body: {
            content: "补充：重点是低打扰和异步任务。",
            thread_id: entry.thread_id,
            happened_at: "2026-10-02T08:00:00Z",
          },
        })
      ).json(),
    );
    const getThread = async () =>
      (await api(cookie, `/api/moments/threads/${entry.thread_id}`)).json<{
        items: Array<{ id: string }>;
      }>();
    expect((await getThread()).items.map((m) => m.id)).toEqual([entry.id, second.id]);
    expect(
      momentSchema.parse(await (await api(cookie, `/api/moments/${entry.id}`)).json())
        .thread_moment_count,
    ).toBe(2);

    const searched = await (
      await api(cookie, "/api/moments?q=咖啡店")
    ).json<{ items: Array<{ id: string }> }>();
    expect(searched.items.map((i) => i.id)).toContain(entry.id);

    const patchRes = await api(cookie, `/api/moments/${entry.id}`, {
      method: "PATCH",
      body: { content: "更新后的产品构思" },
    });
    expect(patchRes.status).toBe(200);
    expect(momentSchema.parse(await patchRes.json()).content).toBe("更新后的产品构思");

    const delRes = await api(cookie, `/api/moments/${entry.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect((await getThread()).items.map((m) => m.id)).toEqual([second.id]);
    expect((await api(cookie, `/api/moments/${entry.id}`)).status).toBe(404);
    const afterDel = await (
      await api(cookie, "/api/moments")
    ).json<{ items: Array<{ id: string }> }>();
    expect(afterDel.items.map((i) => i.id)).toEqual([second.id]);
    for (const remaining of afterDel.items) {
      expect((await api(cookie, `/api/moments/${remaining.id}`, { method: "DELETE" })).status).toBe(
        200,
      );
    }
    const afterDelAll = await (await api(cookie, "/api/moments")).json<{ items: unknown[] }>();
    expect(afterDelAll.items).toHaveLength(0);
  });

  it("publishes Artifacts (v1 -> v2), downloads versions, and keeps them after task deletion", async () => {
    const cookie = await login();
    const routineRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: {
        kind: "routine",
        title: "每周研究简报",
        prompt: "整理本周 AI 动态",
        crons: ["0 9 * * 1"],
        times: ["09:00"],
      },
    });
    expect(routineRes.status).toBe(201);
    const routine = await routineRes.json<{
      id: string;
      kind: string;
      schedule: { status: string };
    }>();
    expect(routine.kind).toBe("routine");
    expect(routine.schedule.status).toBe("active");

    // Publish v1
    const v1Res = await api(cookie, "/api/artifacts", {
      method: "POST",
      body: {
        title: "架构重构总结",
        type: "document",
        summary: "Phase 1–4 摘要",
        content_text: "# v1 正文\n初始版本",
      },
    });
    expect(v1Res.status).toBe(201);
    const v1 = await v1Res.json<{ artifact: { id: string; current_version: number } }>();
    expect(v1.artifact.current_version).toBe(1);

    // Bump to v2
    const v2Res = await api(cookie, "/api/artifacts", {
      method: "POST",
      body: {
        artifact_id: v1.artifact.id,
        base_version: 1,
        expected_current_version: 1,
        title: "架构重构总结修订版",
        type: "document",
        content_text: "# v2 正文\n更新版本",
        change_note: "补充 VPS 审批",
      },
    });
    expect(v2Res.status).toBe(200);
    const detail = artifactDetailSchema.parse(
      await (await api(cookie, `/api/artifacts/${v1.artifact.id}`)).json(),
    );
    expect(detail.artifact.current_version).toBe(2);
    expect(detail.revisions).toHaveLength(2);
    expect(detail.current_revision.content_text).toContain("v2 正文");
    expect(detail.current_revision).toMatchObject({
      version: 2,
      base_version: 1,
      title: "架构重构总结修订版",
    });
    expect(detail.revisions[1]).toMatchObject({
      version: 1,
      base_version: null,
      title: "架构重构总结",
    });
    const stale = await api(cookie, "/api/artifacts", {
      method: "POST",
      body: {
        artifact_id: v1.artifact.id,
        base_version: 1,
        expected_current_version: 1,
        title: "冲突",
        type: "document",
        content_text: "stale",
      },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "VERSION_CONFLICT" },
      current_version: 2,
    });
    for (const version of ["0", "01", "1e0", "1.0", "+1", "9007199254740992"]) {
      const path = `/api/artifacts/${v1.artifact.id}/versions/${version}`;
      expect((await api(cookie, path)).status).toBe(400);
      expect((await api(cookie, path + "/download")).status).toBe(400);
    }

    // Download v1 snapshot
    const dlRes = await api(cookie, `/api/artifacts/${v1.artifact.id}/versions/1/download`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain(
      encodeURIComponent("架构重构总结-v1"),
    );
    expect(await dlRes.text()).toContain("v1 正文");

    // Delete routine task — artifact stays independently accessible.
    expect((await api(cookie, `/api/tasks/${routine.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await api(cookie, `/api/artifacts/${v1.artifact.id}`)).status).toBe(200);
  });

  it("handles Chat + agent publish_artifact tool + search end-to-end", async () => {
    const cookie = await login();
    const directive = JSON.stringify({
      tool: "publish_artifact",
      args: {
        title: "脚本产物",
        type: "code",
        language: "python",
        content_text: "print('hello shiguang')",
        summary: "测试脚本",
      },
      report: {
        kind: "success",
        summary: "已发布 Python 脚本产物",
        user_facing_message: "帮你生成并发布了脚本产物。",
      },
    });
    const sendRes = await api(cookie, "/api/chat/send", {
      method: "POST",
      body: { text: `[mock]${directive}` },
    });
    expect(sendRes.status).toBe(202);

    const outbox = await pollUntil<OutboxMessage>(async () => {
      const h = chatHistoryResponseSchema.parse(
        await (await api(cookie, "/api/chat/history")).json(),
      );
      return h.messages.find((m) => m.parts.some((p) => p.type === "artifact"));
    });
    expect(outbox.parts.some((p) => p.type === "artifact" && p.title === "脚本产物")).toBe(true);
    expect(outbox.parts).toContainEqual(
      expect.objectContaining({
        type: "artifact",
        artifact_id: expect.any(String),
        version: 1,
        title: "脚本产物",
      }),
    );

    const search = await (
      await api(cookie, "/api/chat/search?q=脚本产物")
    ).json<{ items: unknown[] }>();
    expect(search.items.length).toBeGreaterThan(0);
  });

  it("handles Feishu personal DM webhook challenge, dedup, and main chat routing", async () => {
    const cookie = await login();
    const saveRes = await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_demo",
        app_secret: "sec_demo_1234",
        verification_token: "verify_tok_abc",
        allowed_open_id: "ou_me",
      },
    });
    expect(saveRes.status).toBe(200);

    // Challenge verification
    const challengeRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "url_verification",
          token: "verify_tok_abc",
          challenge: "hello-challenge",
        }),
      },
      bindings,
    );
    expect(challengeRes.status).toBe(200);
    expect(await challengeRes.json()).toEqual({ challenge: "hello-challenge" });

    // Invalid token rejected
    const badRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", token: "bad", challenge: "x" }),
      },
      bindings,
    );
    expect(badRes.status).toBe(403);

    const eventPayload = {
      header: {
        event_id: "evt_feishu_001",
        event_type: "im.message.receive_v1",
        token: "verify_tok_abc",
      },
      event: {
        sender: { sender_id: { open_id: "ou_me" }, sender_type: "user" },
        message: {
          message_id: "om_001",
          chat_id: "oc_dm_001",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "来自飞书的测试消息" }),
        },
      },
    };
    const first = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(eventPayload),
      },
      bindings,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, accepted: true });

    // Duplicate event is safely deduplicated
    const dup = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(eventPayload),
      },
      bindings,
    );
    expect(dup.status).toBe(200);
    expect(await dup.json()).toMatchObject({ ok: true, deduplicated: true });

    // RFC-0004: Web and Feishu maintain isolated root sessions.
    const webHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history")).json(),
    );
    expect(webHistory.user_messages.some((m) => m.content === "来自飞书的测试消息")).toBe(false);

    const feishuHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=feishu")).json(),
    );
    expect(
      feishuHistory.user_messages.some(
        (m) => m.channel === "feishu" && m.content === "来自飞书的测试消息",
      ),
    ).toBe(true);
  });

  it("supports 3-layer Memory CRUD with optimistic lock (409), search, Dreaming, Briefings & Diaries", async () => {
    const cookie = await login();
    const tree = memoryTreeSchema.parse(await (await api(cookie, "/api/memories")).json());
    expect(tree.core_index_path).toBe("MEMORY.md");
    expect(tree.profile_path).toBe("PROFILE.md");

    expect(
      (await api(cookie, "/api/memories/folders", { method: "POST", body: { name: "projects" } }))
        .status,
    ).toBe(201);

    const save1 = await api(cookie, "/api/memories/file", {
      method: "PUT",
      body: {
        path: "projects/shiguang.md",
        content_md: "# 拾光重构\n\n完成脑手分离与单人架构。",
        expected_version: 0,
      },
    });
    expect(save1.status).toBe(200);

    // Stale version returns 409 Conflict
    const conflict = await api(cookie, "/api/memories/file", {
      method: "PUT",
      body: {
        path: "projects/shiguang.md",
        content_md: "# 冲突覆盖",
        expected_version: 0,
      },
    });
    expect(conflict.status).toBe(409);

    const memSearch = await (
      await api(cookie, "/api/memories/search?q=脑手分离")
    ).json<{
      items: Array<{ path: string }>;
    }>();
    expect(memSearch.items.some((i) => i.path === "projects/shiguang.md")).toBe(true);

    // Internal channel_root anchors never leak; 4 protected system rhythm tasks are visible.
    const initialTasks = await (
      await api(cookie, "/api/tasks")
    ).json<{
      tasks: Array<{ id: string; is_system: boolean }>;
    }>();
    expect(initialTasks.tasks.map((t) => t.id).sort()).toEqual([
      "sys_companion_diary",
      "sys_dreaming",
      "sys_evening_briefing",
      "sys_morning_briefing",
    ]);
    expect(initialTasks.tasks.every((t) => t.is_system)).toBe(true);
    expect(
      (await api(cookie, "/api/tasks/sys_morning_briefing", { method: "DELETE" })).status,
    ).toBe(403);

    // Dual briefings (morning + evening)
    const morning = await api(cookie, "/api/briefings/generate", {
      method: "POST",
      body: { date: "2026-12-23", period: "morning" },
    });
    const evening = await api(cookie, "/api/briefings/generate", {
      method: "POST",
      body: { date: "2026-12-23", period: "evening" },
    });
    expect(morning.status).toBe(201);
    expect(evening.status).toBe(201);
    const briefingsRaw = await (await api(cookie, "/api/briefings")).text();
    expect(briefingsRaw).not.toContain("回廊");
    expect(briefingsRaw).not.toContain("主对话");
    const briefings = briefingListResponseSchema.parse(JSON.parse(briefingsRaw));
    expect(briefings.items.length).toBe(2);

    // Companion diary generate & edit
    const diaryRes = await api(cookie, "/api/diaries/generate", {
      method: "POST",
      body: { date: "2026-12-23" },
    });
    expect(diaryRes.status).toBe(201);
    const diaryRaw = await diaryRes.text();
    expect(diaryRaw).not.toContain("回廊");
    const diary = companionDiarySchema.parse((JSON.parse(diaryRaw) as { diary: unknown }).diary);
    expect(diary.date).toBe("2026-12-23");

    const updatedDiary = await api(cookie, "/api/diaries/2026-12-23", {
      method: "PUT",
      body: { content_md: "修订后的日记正文" },
    });
    expect(updatedDiary.status).toBe(200);
    expect(companionDiarySchema.parse(await updatedDiary.json()).content_md).toBe(
      "修订后的日记正文",
    );

    // Dreaming trigger + inspector overview
    const dreamRes = await api(cookie, "/api/inspector/dreaming/trigger", { method: "POST" });
    expect(dreamRes.status).toBe(202);
    const overview = inspectorOverviewSchema.parse(
      await (await api(cookie, "/api/inspector/overview")).json(),
    );
    expect(overview.stats.memory_files).toBeGreaterThanOrEqual(4);
  });

  it("validates inspector overview limit bounds, caps dreaming diffs at 5, redacts approval outbox, and writes nothing", async () => {
    const cookie = await login();

    for (const invalidLimit of ["0", "101", "-1", "1.5", "abc"]) {
      const badRes = await api(cookie, `/api/inspector/overview?limit=${invalidLimit}`);
      expect(badRes.status, `limit=${invalidLimit}`).toBe(400);
    }

    const baseTime = Date.parse("2027-01-02T08:00:00.000Z");
    await runInDurableObject(getHub(bindings), async (_instance, state) => {
      const sql = state.storage.sql;
      for (let i = 1; i <= 6; i += 1) {
        const runId = `dream_run_${i}`;
        const at = baseTime + i * 60_000;
        sql.exec(
          `INSERT INTO memory_revisions (id, file_path, prev_md, next_md, source_run_id, created_at)
           VALUES (?, ?, NULL, ?, ?, ?)`,
          `rev_${i}`,
          `notes/d${i}.md`,
          `content ${i}`,
          runId,
          at,
        );
      }
      sql.exec(
        `INSERT INTO tasks (id, kind, title, prompt, status, created_at, updated_at)
         VALUES ('t_once', 'one_off', 'Once', 'p', 'queued', ?, ?)`,
        baseTime,
        baseTime,
      );
      sql.exec(
        `INSERT INTO task_runs (id, task_id, session_kind, status, started_at, updated_at)
         VALUES ('run_once_1', 't_once', 'task', 'running', ?, ?)`,
        baseTime,
        baseTime,
      );
      sql.exec(
        `INSERT INTO task_triggers
          (id, task_id, trigger_kind, cron_expr, fire_at, timezone, target_channel, enabled, overlap_policy, misfire_grace_ms, next_fire_at, created_at, updated_at)
         VALUES ('trg_once_1', 't_once', 'once', NULL, ?, 'Asia/Shanghai', 'web', 1, 'skip', 1800000, NULL, ?, ?)`,
        baseTime + 3_600_000,
        baseTime,
        baseTime,
      );
      sql.exec(
        `INSERT INTO outbox
          (id, target_channel, channel, parts_json, turn_id, trigger_type, trigger_source, origin_message_id, is_final, notified, dispatch_status, created_at)
         VALUES (?, 'chat', 'web', ?, 'turn_apr', 'user_message', 'chat', NULL, 0, 1, 'sent', ?)`,
        "out_apr_redact",
        JSON.stringify([
          {
            type: "approval_request",
            approval_id: "apr_redact",
            tool_name: "mcp_call",
            action_summary: "Sensitive call",
            risk_level: "high",
            status: "pending",
            expires_at: new Date(baseTime + 3_600_000).toISOString(),
            payload: { server_id: "srv_x", tool_name: "op", api_key: "sk-inspector-secret" },
            editable_fields: [
              { key: "arg", label: "Arg", type: "text", value: "sk-inspector-secret" },
            ],
          },
        ]),
        baseTime + 10_000,
      );
    });

    const minRes = await api(cookie, "/api/inspector/overview?limit=1");
    expect(minRes.status).toBe(200);
    const minOverview = inspectorOverviewSchema.parse(await minRes.json());
    expect(minOverview.active_timers).toHaveLength(1);
    expect(minOverview.outbox_recent).toHaveLength(1);
    expect(minOverview.latest_dreaming_diffs).toHaveLength(5);

    const maxRes = await api(cookie, "/api/inspector/overview?limit=100");
    expect(maxRes.status).toBe(200);
    const maxRaw = await maxRes.text();
    expect(maxRaw).not.toContain("sk-inspector-secret");
    const maxOverview = inspectorOverviewSchema.parse(JSON.parse(maxRaw));
    expect(maxOverview.latest_dreaming_diffs.map((d) => d.run_id)).toEqual([
      "dream_run_6",
      "dream_run_5",
      "dream_run_4",
      "dream_run_3",
      "dream_run_2",
    ]);
    expect(maxOverview.active_timers).toContainEqual(
      expect.objectContaining({
        id: "trg_once_1",
        kind: "follow_up",
        due_at: new Date(baseTime + 3_600_000).toISOString(),
        status: "pending",
      }),
    );
    const aprPart = maxOverview.outbox_recent
      .find((item) => item.id === "out_apr_redact")
      ?.parts.find((part) => part.type === "approval_request");
    expect(aprPart?.type).toBe("approval_request");
    if (aprPart?.type === "approval_request") {
      expect(aprPart.editable_fields).toEqual([]);
    }
    expect(maxOverview.stats.active_tasks).toBeGreaterThanOrEqual(1);

    // 在同一 DO 内直接隔离调用 inspectorOverview，排除 HTTP 鉴权写入并捕获 INSERT/UPDATE/DELETE。
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const sql = state.storage.sql;
      const totalChanges = () => Number(sql.exec("SELECT total_changes() AS c").one().c);
      const before = totalChanges();
      await instance.inspectorOverview(100);
      const afterRead = totalChanges();
      expect(afterRead - before).toBe(0);

      // 正对照：原地 UPDATE 不改变行数，但 total_changes() 必须检出写入。
      sql.exec("UPDATE tasks SET title = title WHERE id = 't_once'");
      expect(totalChanges() - afterRead).toBe(1);
    });
  });

  it("keeps a parked Run cancellable when pausing a Routine and resolves its card once", async () => {
    const cookie = await login();
    const server = await api(cookie, "/api/settings/capabilities/mcp", {
      method: "POST",
      body: {
        name: "Approval fixture",
        url: "https://mcp.example.test/fixture",
        transport: "streamable_http",
        enabled: true,
        require_approval: true,
      },
    });
    expect(server.status).toBe(201);
    const directive = {
      tool: "mcp_call",
      args: { server_id: (await server.json<{ id: string }>()).id, tool_name: "preview" },
    };
    const task = await api(cookie, "/api/tasks", {
      method: "POST",
      body: {
        kind: "routine",
        title: "审批测试",
        crons: ["0 9 * * 1"],
        times: ["09:00"],
        prompt: `[mock]${JSON.stringify(directive)}`,
      },
    });
    const path = `/api/tasks/${(await task.json<{ id: string }>()).id}`;
    expect((await api(cookie, `${path}/run`, { method: "POST" })).status).toBe(202);
    const detail = async () => taskDetailSchema.parse(await (await api(cookie, path)).json());
    const card = async () =>
      (await detail()).messages
        .flatMap((m) => m.parts)
        .find((part) => part.type === "approval_request");
    const pending = await pollUntil(card);
    expect(pending.status).toBe("pending");
    expect(
      (await api(cookie, path, { method: "PATCH", body: { schedule_status: "paused" } })).status,
    ).toBe(200);
    expect((await detail()).task).toMatchObject({
      status: "waiting",
      schedule: { status: "paused" },
    });
    expect(await (await api(cookie, `${path}/cancel`, { method: "POST" })).json()).toMatchObject({
      ok: true,
    });
    expect((await detail()).runs[0]?.status).toBe("cancelled");
    expect(await card()).toMatchObject({ approval_id: pending.approval_id, status: "rejected" });
    expect(await getHub(bindings).listApprovals("rejected")).toContainEqual(
      expect.objectContaining({ id: pending.approval_id, execution_result: null }),
    );
    expect(
      (
        await api(cookie, `/api/approvals/${pending.approval_id}/resolve`, {
          method: "POST",
          body: { decision: "approve" },
        })
      ).status,
    ).toBe(409);
    expect((await card())?.status).toBe("rejected");
  });

  it("manages 4-group Settings, MCP CRUD, Skills toggle, Machine token rotation, and high-risk Approval gate", async () => {
    const cookie = await login();

    // The legacy token endpoint only rotates an existing Home.
    const installation = await api(cookie, "/api/settings/capabilities/machines/installations", {
      method: "POST",
      body: { role: "primary" },
    });
    const { pairing_code } = machineInstallationSchema.parse(await installation.json());
    expect(
      (await api("", "/api/machine/pair", { method: "POST", body: { pairing_code } })).status,
    ).toBe(200);
    const rotRes = await api(cookie, "/api/settings/capabilities/machine/rotate-token", {
      method: "POST",
    });
    expect(rotRes.status).toBe(200);
    const rotated = machineTokenRotateResponseSchema.parse(await rotRes.json());
    expect(rotated.plain_token.startsWith("sgm_")).toBe(true);

    // Verify token via DO RPC
    const hub = getHub(bindings);
    expect(await hub.verifyMachineToken(rotated.plain_token)).toBe(rotated.node.id);
    expect(await hub.verifyMachineToken("wrong-token")).toBeNull();

    // MCP server CRUD
    const mcpCreate = await api(cookie, "/api/settings/capabilities/mcp", {
      method: "POST",
      body: {
        name: "GitHub MCP",
        url: "https://mcp.example.test/github",
        transport: "streamable_http",
        enabled: true,
        require_approval: true,
        auth_header: "Bearer gh_demo",
      },
    });
    expect(mcpCreate.status).toBe(201);
    const mcp = await mcpCreate.json<{ id: string; has_auth_header: boolean }>();
    expect(mcp.has_auth_header).toBe(true);

    // Skills toggle
    const skillPatch = await api(cookie, "/api/settings/capabilities/skills/vps-ops", {
      method: "PATCH",
      body: { enabled: false },
    });
    expect(skillPatch.status).toBe(200);
    expect((await skillPatch.json<{ enabled: boolean }>()).enabled).toBe(false);

    // Settings overview validates 4-group contract
    const overviewRes = await api(cookie, "/api/settings/overview");
    expect(overviewRes.status).toBe(200);
    const overview = settingsOverviewSchema.parse(await overviewRes.json());
    expect(overview.account.auth_mode).toBe("passcode");
    expect(overview.capabilities.mcp_servers).toHaveLength(1);
    expect(overview.capabilities.machine?.has_token).toBe(true);

    // MCP remains independently approval-gated; Machine itself is not.
    const taskDirective = JSON.stringify({
      tool: "mcp_call",
      args: {
        server_id: mcp.id,
        tool_name: "delete_repo",
        arguments_json: '{"target":"old-cache"}',
      },
      report: { kind: "success", summary: "审批流程完成", user_facing_message: "已处理审批。" },
    });
    const taskRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: {
        kind: "one_off",
        title: "清理缓存",
        prompt: `[mock]${taskDirective}`,
      },
    });
    expect(taskRes.status).toBe(201);
    const task = await taskRes.json<{ id: string }>();

    const pendingApproval = await pollUntil<{ id: string; tool_name: string; risk_level: string }>(
      async () => {
        const res = await (
          await api(cookie, "/api/approvals?status=pending")
        ).json<{
          items: Array<{ id: string; tool_name: string; risk_level: string }>;
        }>();
        return res.items[0] ?? null;
      },
    );
    expect(pendingApproval.tool_name).toBe("mcp_call");
    expect(pendingApproval.risk_level).toBe("high");

    // Task status should be waiting
    const waitingDetail = taskDetailSchema.parse(
      await (await api(cookie, `/api/tasks/${task.id}`)).json(),
    );
    expect(waitingDetail.task.status).toBe("waiting");

    // Reject the high-risk command -> task unparks cleanly and finishes without running destructive op
    const resolveRes = await api(cookie, `/api/approvals/${pendingApproval.id}/resolve`, {
      method: "POST",
      body: { decision: "reject", note: "暂时不要删" },
    });
    expect(resolveRes.status).toBe(202);

    const finishedDetail = await pollUntil(async () => {
      const d = taskDetailSchema.parse(await (await api(cookie, `/api/tasks/${task.id}`)).json());
      return d.task.status === "done" ? d : null;
    });
    expect(finishedDetail.task.status).toBe("done");

    // Delete MCP server cleanly
    expect(
      (await api(cookie, `/api/settings/capabilities/mcp/${mcp.id}`, { method: "DELETE" })).status,
    ).toBe(200);

    // Verify the application schema in the running Durable Object.
    const tables = await runInDurableObject(hub, async (_instance, state) => {
      const cursor = state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type='table'`);
      return cursor.toArray().map((row) => String(row.name));
    });
    expect(tables).toContain("artifacts");
    expect(tables).toContain("artifact_revisions");
    expect(tables).toContain("moments");
    expect(tables).toContain("tasks");
    expect(tables).toContain("task_runs");
    expect(tables).toContain("task_triggers");
    expect(tables).toContain("channel_roots");
    expect(tables).toContain("channel_events");
    expect(tables).toContain("mcp_servers");
    expect(tables).toContain("machine_nodes");
    expect(tables).toEqual(
      expect.arrayContaining([
        "threads",
        "tags",
        "moment_tags",
        "moment_attachments",
        "moment_fts",
      ]),
    );
  });
});
