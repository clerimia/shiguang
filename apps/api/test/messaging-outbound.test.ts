import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxMessage } from "@shiguang/shared";
import {
  dispatchDueOutbound,
  dispatchOutboundMessage,
  reconcileOutboundDelivery,
  type OutboundCoordinatorDeps,
  type OutboundStore,
} from "../src/channels/outbound";
import {
  appendOutboxMessage,
  findOutboxById,
  markOutboxSent,
  getOutboundDelivery,
  listDueOutboundOutbox,
  nextOutboundRetryAt,
  updateApprovalPart,
  upsertOutboundDeliveryState,
} from "../src/durable/repos/outbox";
import { getLastInboundChannelTarget } from "../src/durable/repos/channels";
import { createApprovalIfAbsent, settleApproval } from "../src/durable/repos/approvals";
import {
  buildApprovalJumpUrl,
  buildTaskTerminalParts,
  formatOutboundMessageText,
} from "../src/agent/extensions/messaging";
import { UserHub, getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";

const bindings = env as unknown as Env;

const outboundStore: OutboundStore = {
  getLastInboundChannelTarget,
  findOutboxById,
  getOutboundDelivery,
  listDueOutboundOutbox,
  markOutboxSent,
  upsertOutboundDeliveryState,
};

const makeFeishuMessage = (
  id = "msg_out_1",
  parts: OutboxMessage["parts"] = [{ type: "text", text: "你好，任务已完成" }],
): OutboxMessage => ({
  id,
  target_channel: "chat:feishu",
  channel: "feishu",
  parts,
  lineage: {
    turn_id: "turn_1",
    trigger_type: "background_task",
    trigger_source: "task:t_1",
    origin_message_id: null,
    source_channel: "feishu",
    is_final: true,
  },
  notified: true,
  dispatch_status: "pending",
  created_at: new Date(1_700_000_000_000).toISOString(),
});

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

const makeFeishuReceiverDouble = () => {
  const received: Array<{ receiveId: string; text: string; uuid?: string }> = [];
  const seenUuids = new Map<string, string>();
  let behavior: (
    attempt: number,
    body: { receive_id: string; content: string; uuid?: string },
  ) => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ code: 0, data: { message_id: "om_ok" } }), { status: 200 });
  let sendAttempts = 0;

  const install = () =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "t_double", expire: 7200 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("open.feishu.cn/open-apis/im/v1/messages")) {
        sendAttempts += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          receive_id: string;
          content: string;
          uuid?: string;
        };
        const text = (JSON.parse(body.content) as { text: string }).text;
        return behavior(sendAttempts, { ...body, content: text });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

  return {
    received,
    seenUuids,
    get sendAttempts() {
      return sendAttempts;
    },
    setBehavior(fn: typeof behavior) {
      behavior = fn;
    },
    acceptAndRecord(body: { receive_id: string; content: string; uuid?: string }) {
      if (body.uuid && seenUuids.has(body.uuid)) {
        return seenUuids.get(body.uuid)!;
      }
      const messageId = `om_recv_${received.length + 1}`;
      received.push({
        receiveId: body.receive_id,
        text: body.content,
        ...(body.uuid ? { uuid: body.uuid } : {}),
      });
      if (body.uuid) seenUuids.set(body.uuid, messageId);
      return messageId;
    },
    install,
  };
};

beforeEach(async () => {
  await reset();
});

describe("Reliable outbound delivery state machine", () => {
  it("schedules and dispatches a due retry behind more than 100 quarantined messages", async () => {
    await login();
    await runInDurableObject(getHub(bindings), async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = 1_700_000_000_000;
      let lastId = "";
      for (let i = 0; i <= 101; i++) {
        const msg = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: makeFeishuMessage().parts,
            lineage: makeFeishuMessage().lineage,
            notified: true,
            runAnswerId: `blocked:${i}`,
          },
          now + i,
        );
        lastId = msg.id;
        await upsertOutboundDeliveryState(
          db,
          {
            channel: "feishu",
            outboxId: msg.id,
            targetId: "ou_owner",
            attemptCount: 1,
            deliveryStatus: i === 101 ? "retryable_failed" : "unknown_outcome",
            nextRetryAt: i === 101 ? now + 500 : null,
            supportsDedupe: false,
            dedupeKey: null,
          },
          now + i,
        );
      }
      expect(await nextOutboundRetryAt(db)).toBe(now + 500);
      expect(await listDueOutboundOutbox(db, "feishu", now + 499, 1)).toEqual([]);
      expect(
        (await listDueOutboundOutbox(db, "feishu", now + 500, 1)).map((item) => item.id),
      ).toEqual([lastId]);
    });
  });
  it("backs off on 429 Retry-After, retries when due, and confirms delivered with exact receiver count", async () => {
    const cookie = await login();
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_outbox",
        app_secret: "sec_outbox_123",
        allowed_open_id: "ou_owner",
      },
    });

    const receiver = makeFeishuReceiverDouble();
    receiver.setBehavior((attempt, body) => {
      if (attempt === 1) {
        return new Response(JSON.stringify({ code: 99991400, msg: "rate limited" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "5" },
        });
      }
      const messageId = receiver.acceptAndRecord(body);
      return new Response(JSON.stringify({ code: 0, data: { message_id: messageId } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const spy = receiver.install();
    const hub = getHub(bindings);

    try {
      let clock = 1_700_000_000_000;
      const msg = await runInDurableObject(hub, async (_inst, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        const inserted = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: [{ type: "text", text: "限流重试消息" }],
            lineage: makeFeishuMessage().lineage,
            notified: true,
            runAnswerId: "out:429:1",
          },
          clock,
        );
        const deps: OutboundCoordinatorDeps = {
          store: outboundStore,
          db,
          now: () => clock,
          feishuSecrets: {
            enabled: true,
            appId: "cli_outbox",
            appSecret: "sec_outbox_123",
            verificationToken: undefined,
            encryptKey: undefined,
            allowedOpenId: "ou_owner",
          },
          broadcast: async () => false,
          pushOffline: async () => undefined,
        };

        const first = await dispatchOutboundMessage(deps, "feishu", inserted);
        expect(first.delivery_status).toBe("retryable_failed");
        expect(first.attempt_count).toBe(1);
        expect(first.last_http_status).toBe(429);
        expect(first.next_retry_at).toBe(clock + 5_000);
        expect(receiver.received).toHaveLength(0);

        // Before Retry-After elapses, due sweep does NOT send again.
        clock += 4_000;
        const early = await dispatchDueOutbound(deps, "feishu", clock);
        expect(early).toHaveLength(0);
        expect(receiver.sendAttempts).toBe(1);
        expect(await nextOutboundRetryAt(db)).toBe(1_700_000_005_000);

        // After Retry-After elapses, due sweep delivers exactly once.
        clock += 1_000;
        const due = await dispatchDueOutbound(deps, "feishu", clock);
        expect(due).toHaveLength(1);
        expect(due[0]?.delivery_status).toBe("delivered");
        expect(due[0]?.external_message_id).toBe("om_recv_1");
        expect(receiver.received).toHaveLength(1);
        expect(receiver.sendAttempts).toBe(2);

        // Re-running dispatch after delivery is a no-op.
        const replay = await dispatchOutboundMessage(deps, "feishu", inserted);
        expect(replay.delivery_status).toBe("delivered");
        expect(receiver.received).toHaveLength(1);
        expect(receiver.sendAttempts).toBe(2);
        return inserted;
      });

      const persisted = await runInDurableObject(hub, async (_inst, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        return {
          delivery: await getOutboundDelivery(db, "feishu", msg.id),
          outboxStatus: state.storage.sql
            .exec(`SELECT dispatch_status FROM outbox WHERE id = ?`, msg.id)
            .one().dispatch_status,
        };
      });
      expect(persisted.delivery?.delivery_status).toBe("delivered");
      expect(persisted.outboxStatus).toBe("sent");
    } finally {
      spy.mockRestore();
    }
  });

  it("retries safely on network disconnect with exponential backoff", async () => {
    const receiver = makeFeishuReceiverDouble();
    receiver.setBehavior((attempt, body) => {
      if (attempt === 1) {
        throw new TypeError("fetch failed: ECONNREFUSED");
      }
      if (attempt === 2) {
        return new Response("unavailable", { status: 503 });
      }
      const messageId = receiver.acceptAndRecord(body);
      return new Response(JSON.stringify({ code: 0, data: { message_id: messageId } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const spy = receiver.install();
    const hub = getHub(bindings);

    try {
      let clock = 1_700_000_000_000;
      await runInDurableObject(hub, async (_inst, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        const inserted = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: [{ type: "text", text: "断网恢复消息" }],
            lineage: makeFeishuMessage().lineage,
            notified: true,
            runAnswerId: "out:net:1",
          },
          clock,
        );
        const deps: OutboundCoordinatorDeps = {
          store: outboundStore,
          db,
          now: () => clock,
          feishuSecrets: {
            enabled: true,
            appId: "cli_net",
            appSecret: "sec_net",
            verificationToken: undefined,
            encryptKey: undefined,
            allowedOpenId: "ou_owner",
          },
          broadcast: async () => false,
          pushOffline: async () => undefined,
        };

        const r1 = await dispatchOutboundMessage(deps, "feishu", inserted);
        expect(r1.delivery_status).toBe("retryable_failed");
        expect(r1.attempt_count).toBe(1);
        const delay1 = r1.next_retry_at! - clock;
        expect(delay1).toBeGreaterThanOrEqual(1_000);

        clock = r1.next_retry_at!;
        const r2 = await dispatchDueOutbound(deps, "feishu", clock);
        expect(r2[0]?.delivery_status).toBe("retryable_failed");
        expect(r2[0]?.attempt_count).toBe(2);
        const delay2 = r2[0]!.next_retry_at! - clock;
        expect(delay2).toBeGreaterThan(delay1);

        clock = r2[0]!.next_retry_at!;
        const r3 = await dispatchDueOutbound(deps, "feishu", clock);
        expect(r3[0]?.delivery_status).toBe("delivered");
        expect(receiver.received).toHaveLength(1);
        expect(receiver.sendAttempts).toBe(3);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("pauses unknown_outcome without deduplication across DO restart until owner reconciles", async () => {
    const receiver = makeFeishuReceiverDouble();
    receiver.setBehavior((_attempt, body) => {
      // External receiver DID accept and store the message, but response receipt is lost/corrupted!
      receiver.acceptAndRecord(body);
      return new Response("{truncated", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const spy = receiver.install();
    const hub = getHub(bindings);

    try {
      const clock = 1_700_000_000_000;
      const outboxId = await runInDurableObject(hub, async (_inst, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        const inserted = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: [{ type: "text", text: "回执丢失消息" }],
            lineage: makeFeishuMessage().lineage,
            notified: true,
            runAnswerId: "out:lost:1",
          },
          clock,
        );
        const deps: OutboundCoordinatorDeps = {
          store: outboundStore,
          db,
          now: () => clock,
          feishuSecrets: {
            enabled: true,
            appId: "cli_lost",
            appSecret: "sec_lost",
            verificationToken: undefined,
            encryptKey: undefined,
            allowedOpenId: "ou_owner",
          },
          broadcast: async () => false,
          pushOffline: async () => undefined,
        };
        const result = await dispatchOutboundMessage(deps, "feishu", inserted, {
          supportsDedupe: false,
        });
        expect(result.delivery_status).toBe("unknown_outcome");
        expect(result.next_retry_at).toBeNull();
        expect(receiver.received).toHaveLength(1);
        return inserted.id;
      });

      // Simulate DO restart & alarm sweep: unknown_outcome MUST stay paused and NOT duplicate!
      await runInDurableObject(hub, async (_inst, state) => {
        const restarted = new UserHub(state, bindings);
        await restarted.alarm();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const afterRestart = await getOutboundDelivery(db, "feishu", outboxId);
        expect(afterRestart?.delivery_status).toBe("unknown_outcome");
        expect(afterRestart?.next_retry_at).toBeNull();
        expect(await listDueOutboundOutbox(db, "feishu", clock + 999_999_999)).toEqual([]);
      });
      expect(receiver.sendAttempts).toBe(1);
      expect(receiver.received).toHaveLength(1);

      // Owner reconciles as confirmed delivered (checked Feishu DM manually).
      await runInDurableObject(hub, async (_inst, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        const deps: OutboundCoordinatorDeps = {
          store: outboundStore,
          db,
          now: () => clock + 60_000,
          feishuSecrets: undefined,
          broadcast: async () => false,
          pushOffline: async () => undefined,
        };
        const reconciled = await reconcileOutboundDelivery(deps, {
          channel: "feishu",
          outboxId,
          action: "confirm_delivered",
          note: "主人已在飞书核对收到",
        });
        expect(reconciled.delivery_status).toBe("delivered");
        expect(reconciled.reconcile_note).toBe("主人已在飞书核对收到");
        const outboxRow = state.storage.sql
          .exec(`SELECT dispatch_status FROM outbox WHERE id = ?`, outboxId)
          .one();
        expect(outboxRow.dispatch_status).toBe("sent");
      });
      expect(receiver.received).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("retries lost receipt safely when receiver supports deduplication key", async () => {
    const receiver = makeFeishuReceiverDouble();
    receiver.setBehavior((attempt, body) => {
      const messageId = receiver.acceptAndRecord(body);
      if (attempt === 1) {
        return new Response("gateway timeout", { status: 504 });
      }
      return new Response(JSON.stringify({ code: 0, data: { message_id: messageId } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const spy = receiver.install();
    const hub = getHub(bindings);

    try {
      let clock = 1_700_000_000_000;
      await runInDurableObject(hub, async (_inst, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        const inserted = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: [{ type: "text", text: "幂等去重消息" }],
            lineage: makeFeishuMessage().lineage,
            notified: true,
            runAnswerId: "out:dedupe:1",
          },
          clock,
        );
        const deps: OutboundCoordinatorDeps = {
          store: outboundStore,
          db,
          now: () => clock,
          feishuSecrets: {
            enabled: true,
            appId: "cli_dedupe",
            appSecret: "sec_dedupe",
            verificationToken: undefined,
            encryptKey: undefined,
            allowedOpenId: "ou_owner",
          },
          broadcast: async () => false,
          pushOffline: async () => undefined,
        };

        const r1 = await dispatchOutboundMessage(deps, "feishu", inserted, {
          supportsDedupe: true,
        });
        expect(r1.delivery_status).toBe("retryable_failed");
        expect(r1.dedupe_key).toBeTruthy();

        clock = r1.next_retry_at!;
        const r2 = await dispatchDueOutbound(deps, "feishu", clock);
        expect(r2[0]?.delivery_status).toBe("delivered");
        expect(receiver.sendAttempts).toBe(2);
        // Receiver deduplicated using uuid -> exactly 1 unique delivery!
        expect(receiver.received).toHaveLength(1);
        expect(receiver.received[0]?.uuid).toBe(r1.dedupe_key);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("delivers approval jump link and task terminal conclusion to Feishu DM without mixing Web history", async () => {
    const cookie = await login();
    const receiver = makeFeishuReceiverDouble();
    receiver.setBehavior((_attempt, body) => {
      const messageId = receiver.acceptAndRecord(body);
      return new Response(JSON.stringify({ code: 0, data: { message_id: messageId } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const spy = receiver.install();
    const hub = getHub(bindings);

    try {
      const now = 1_700_000_000_000;
      const approvalMsg = makeFeishuMessage("msg_apr_1", [
        {
          type: "approval_request",
          approval_id: "apr_link_1",
          task_id: "task_1",
          run_id: "run_1",
          tool_name: "machine.exec",
          action_summary: "重启服务",
          risk_level: "high",
          status: "pending",
          expires_at: new Date(now + 48 * 3600_000).toISOString(),
          payload: { command: "systemctl restart app" },
          editable_fields: [],
        },
      ]);
      expect(buildApprovalJumpUrl("apr_link_1", "https://bot.example.com")).toBe(
        "https://bot.example.com/approvals/apr_link_1",
      );
      expect(buildApprovalJumpUrl("apr_link_1")).toBe("/approvals/apr_link_1");
      expect(
        formatOutboundMessageText(approvalMsg, { publicBaseUrl: "https://bot.example.com" }),
      ).toContain("https://bot.example.com/approvals/apr_link_1");

      const terminalMsg = makeFeishuMessage(
        "msg_term_1",
        buildTaskTerminalParts({
          taskId: "task_9",
          runId: "run_9",
          title: "夜间巡检",
          status: "done",
          summary: "所有检查项通过",
          targetChannel: "feishu",
        }),
      );

      await runInDurableObject(hub, async (_inst, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        // Seed isolated Web message.
        await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:web",
            channel: "web",
            parts: [{ type: "text", text: "Web 专属消息" }],
            lineage: { ...makeFeishuMessage().lineage, source_channel: "web" },
            notified: true,
            runAnswerId: "web:only:1",
          },
          now,
        );
        const insertedApr = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: approvalMsg.parts,
            lineage: approvalMsg.lineage,
            notified: true,
            runAnswerId: "feishu:apr:1",
          },
          now,
        );
        const insertedTerm = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: terminalMsg.parts,
            lineage: terminalMsg.lineage,
            notified: true,
            runAnswerId: "feishu:term:1",
          },
          now + 1,
        );
        const deps: OutboundCoordinatorDeps = {
          store: outboundStore,
          db,
          now: () => now,
          publicBaseUrl: "https://bot.example.com",
          feishuSecrets: {
            enabled: true,
            appId: "cli_dm",
            appSecret: "sec_dm",
            verificationToken: undefined,
            encryptKey: undefined,
            allowedOpenId: "ou_owner",
          },
          broadcast: async () => false,
          pushOffline: async () => undefined,
        };
        await dispatchOutboundMessage(deps, "feishu", insertedApr);
        await dispatchOutboundMessage(deps, "feishu", insertedTerm);
      });

      expect(receiver.received).toHaveLength(2);
      expect(receiver.received[0]?.text).toContain("https://bot.example.com/approvals/apr_link_1");
      expect(receiver.received[0]?.text).toContain("重启服务");
      expect(receiver.received[1]?.text).toContain("[任务 · done] 夜间巡检: 所有检查项通过");

      // Web history MUST NOT contain Feishu-only messages; Feishu history MUST NOT contain Web-only messages.
      const webRes = await (
        await api(cookie, "/api/chat/history?channel=web")
      ).json<{
        messages: OutboxMessage[];
      }>();
      const feishuRes = await (
        await api(cookie, "/api/chat/history?channel=feishu")
      ).json<{
        messages: OutboxMessage[];
      }>();
      expect(webRes.messages.some((m) => JSON.stringify(m.parts).includes("Web 专属消息"))).toBe(
        true,
      );
      expect(webRes.messages.some((m) => JSON.stringify(m.parts).includes("夜间巡检"))).toBe(false);
      expect(feishuRes.messages.some((m) => JSON.stringify(m.parts).includes("夜间巡检"))).toBe(
        true,
      );
      expect(feishuRes.messages.some((m) => JSON.stringify(m.parts).includes("Web 专属消息"))).toBe(
        false,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("exposes single-approval endpoint with explicit pending, resolved, expired, and 404 states plus outbound reconcile API", async () => {
    const cookie = await login();
    const hub = getHub(bindings);
    const now = Date.now();

    await runInDurableObject(hub, async (_inst, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await createApprovalIfAbsent(
        db,
        {
          id: "apr_pending",
          sessionId: "task_1",
          taskId: "task_1",
          runId: "run_1",
          toolTaskId: 1,
          toolName: "machine.exec",
          toolCallId: "tc_1",
          actionSummary: "待处理操作",
          riskLevel: "high",
          params: { command: "ls" },
          expiresAt: now + 3_600_000,
        },
        now,
      );
      await createApprovalIfAbsent(
        db,
        {
          id: "apr_resolved",
          sessionId: "task_2",
          taskId: "task_2",
          runId: "run_2",
          toolTaskId: 2,
          toolName: "machine.exec",
          toolCallId: "tc_2",
          actionSummary: "已处理操作",
          riskLevel: "medium",
          params: { command: "pwd" },
          expiresAt: now + 3_600_000,
        },
        now,
      );
      await settleApproval(updateApprovalPart, db, "apr_resolved", "approved", now + 10);
      await createApprovalIfAbsent(
        db,
        {
          id: "apr_expired",
          sessionId: "task_3",
          taskId: "task_3",
          runId: "run_3",
          toolTaskId: 3,
          toolName: "machine.exec",
          toolCallId: "tc_3",
          actionSummary: "已过期操作",
          riskLevel: "high",
          params: { command: "echo hi" },
          expiresAt: now - 1_000,
        },
        now - 10_000,
      );
    });

    const pRes = await api(cookie, "/api/approvals/apr_pending");
    expect(pRes.status).toBe(200);
    expect(
      (await pRes.json<{ approval: { id: string; status: string } }>()).approval,
    ).toMatchObject({
      id: "apr_pending",
      status: "pending",
    });

    const rRes = await api(cookie, "/api/approvals/apr_resolved");
    expect(rRes.status).toBe(200);
    expect((await rRes.json<{ approval: { status: string } }>()).approval.status).toBe("approved");

    const eRes = await api(cookie, "/api/approvals/apr_expired");
    expect(eRes.status).toBe(200);
    expect((await eRes.json<{ approval: { status: string } }>()).approval.status).toBe("expired");

    const missingRes = await api(cookie, "/api/approvals/apr_missing");
    expect(missingRes.status).toBe(404);

    // Outbound HTTP list & reconcile endpoints.
    const outboxId = await runInDurableObject(hub, async (_inst, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const msg = await appendOutboxMessage(
        db,
        {
          targetChannel: "chat:feishu",
          channel: "feishu",
          parts: [{ type: "text", text: "待核对消息" }],
          lineage: makeFeishuMessage().lineage,
          notified: true,
          runAnswerId: "out:reconcile:http",
        },
        now,
      );
      return msg.id;
    });
    const skipRes = await api(cookie, `/api/channels/feishu/outbound/${outboxId}/reconcile`, {
      method: "POST",
      body: { action: "skip", note: "无需补发" },
    });
    expect(skipRes.status).toBe(200);
    expect(
      (await skipRes.json<{ delivery: { delivery_status: string; last_error_code: string } }>())
        .delivery,
    ).toMatchObject({
      delivery_status: "unknown_outcome",
      last_error_code: "SKIPPED_BY_OWNER",
    });

    const listRes = await api(cookie, "/api/channels/feishu/outbound?status=unknown_outcome");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json<{ items: Array<{ outbox_id: string }> }>();
    expect(listBody.items.map((i) => i.outbox_id)).toContain(outboxId);
  });
});
