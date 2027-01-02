import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatHistoryResponseSchema, taskDetailSchema, type OutboxMessage } from "@shiguang/shared";
import { getChannelAdapter, getChannelRootSpec, resolveOutboxTargetChannel } from "../src/channels";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";

const bindings = env as unknown as Env;
const encoder = new TextEncoder();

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

const encryptFeishuPayload = async (obj: unknown, encryptKey: string): Promise<string> => {
  const keyDigest = await crypto.subtle.digest("SHA-256", encoder.encode(encryptKey));
  const key = await crypto.subtle.importKey("raw", keyDigest, { name: "AES-CBC" }, false, [
    "encrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const plaintext = encoder.encode(JSON.stringify(obj));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, plaintext),
  );
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  let binary = "";
  for (const byte of combined) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const signFeishuRawBody = async (
  rawBody: string,
  timestamp: string,
  nonce: string,
  encryptKey: string,
): Promise<string> => {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(`${timestamp}${nonce}${encryptKey}${rawBody}`),
    ),
  );
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

beforeEach(async () => {
  await reset();
});

describe("Channel Interface & Feishu Webhook Contract", () => {
  it("handles encrypted url_verification challenge and rejects missing/tampered signatures", async () => {
    const cookie = await login();
    const encryptKey = "enc_secret_for_contract_test";
    const verificationToken = "verify_tok_contract";

    const saveRes = await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_contract",
        app_secret: "sec_contract_1234",
        verification_token: verificationToken,
        encrypt_key: encryptKey,
        allowed_open_id: "ou_owner",
      },
    });
    expect(saveRes.status).toBe(200);

    const encrypted = await encryptFeishuPayload(
      { type: "url_verification", token: verificationToken, challenge: "ch_encrypted_ok" },
      encryptKey,
    );
    const rawBody = JSON.stringify({ encrypt: encrypted });
    const ts = "1700000100";
    const nonce = "nonce_abc";
    const sig = await signFeishuRawBody(rawBody, ts, nonce, encryptKey);

    // Valid encrypted challenge with valid signature succeeds.
    const okRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": ts,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": sig,
        },
        body: rawBody,
      },
      bindings,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ challenge: "ch_encrypted_ok" });

    // Missing signature when encrypt_key is configured MUST be rejected (fail closed).
    const missingSigRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      },
      bindings,
    );
    expect(missingSigRes.status).toBe(403);

    // Tampered signature MUST be rejected.
    const badSigRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": ts,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": "0".repeat(64),
        },
        body: rawBody,
      },
      bindings,
    );
    expect(badSigRes.status).toBe(403);
  });

  it("normalizes encrypted Feishu DM into isolated feishu root session, delivers outbound reply, and shares tasks & artifacts", async () => {
    const cookie = await login();
    const hub = getHub(bindings);
    const encryptKey = "enc_secret_dm_flow";
    const verificationToken = "verify_tok_dm";

    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_dm",
        app_secret: "sec_dm_1234",
        verification_token: verificationToken,
        encrypt_key: encryptKey,
        allowed_open_id: "ou_me",
      },
    });

    // Mock Feishu OpenAPI token + send endpoints (no live network in tests).
    const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "t_mock_123", expire: 7200 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("open.feishu.cn/open-apis/im/v1/messages")) {
        sentPayloads.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_outbound_1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected external fetch in test: ${url}`);
    });

    try {
      // Seed shared artifact + web-only message.
      const published = await hub.publishArtifact({
        title: "跨端共享产物",
        type: "document",
        content_text: "shared-v1",
      });
      await hub.sendChat({ text: "Web 端独立对话内容", channel: "web" });

      // Send encrypted Feishu DM webhook.
      const dmEvent = {
        schema: "2.0",
        header: {
          event_id: "evt_enc_dm_001",
          event_type: "im.message.receive_v1",
          token: verificationToken,
        },
        event: {
          sender: { sender_id: { open_id: "ou_me" }, sender_type: "user" },
          message: {
            message_id: "om_in_001",
            chat_id: "oc_dm_contract",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "来自加密飞书的问候" }),
          },
        },
      };
      const rawBody = JSON.stringify({
        encrypt: await encryptFeishuPayload(dmEvent, encryptKey),
      });
      const ts = "1700000200";
      const nonce = "nonce_dm";
      const sig = await signFeishuRawBody(rawBody, ts, nonce, encryptKey);

      const res = await app.request(
        "/api/channels/feishu/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-lark-request-timestamp": ts,
            "x-lark-request-nonce": nonce,
            "x-lark-signature": sig,
          },
          body: rawBody,
        },
        bindings,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, accepted: true });

      // Duplicate encrypted event deduplicated via single channel_events table.
      const dupRes = await app.request(
        "/api/channels/feishu/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-lark-request-timestamp": ts,
            "x-lark-request-nonce": nonce,
            "x-lark-signature": sig,
          },
          body: rawBody,
        },
        bindings,
      );
      expect(dupRes.status).toBe(200);
      expect(await dupRes.json()).toMatchObject({ ok: true, deduplicated: true });

      // Wait for Feishu assistant reply in outbox + outbound Feishu API call.
      const feishuOutbox = await pollUntil<OutboxMessage>(async () => {
        const h = chatHistoryResponseSchema.parse(
          await (await api(cookie, "/api/chat/history?channel=feishu")).json(),
        );
        return h.messages.find((m) => m.channel === "feishu" && m.target_channel === "chat:feishu");
      });
      expect(feishuOutbox.target_channel).toBe("chat:feishu");

      await pollUntil(async () => (sentPayloads.length > 0 ? true : null));
      expect(sentPayloads[0]?.url).toContain("receive_id_type=chat_id");
      expect(sentPayloads[0]?.body).toMatchObject({
        receive_id: "oc_dm_contract",
        msg_type: "text",
      });

      // Verify single channel_roots, single channel_events dedupe/outbound records, and strict isolation.
      const webHistory = chatHistoryResponseSchema.parse(
        await (await api(cookie, "/api/chat/history?channel=web")).json(),
      );
      expect(webHistory.user_messages.some((m) => m.content === "Web 端独立对话内容")).toBe(true);
      expect(webHistory.user_messages.some((m) => m.content === "来自加密飞书的问候")).toBe(false);

      const feishuHistory = chatHistoryResponseSchema.parse(
        await (await api(cookie, "/api/chat/history?channel=feishu")).json(),
      );
      expect(feishuHistory.user_messages.some((m) => m.content === "来自加密飞书的问候")).toBe(
        true,
      );
      expect(feishuHistory.user_messages.some((m) => m.content === "Web 端独立对话内容")).toBe(
        false,
      );

      // Shared tasks & artifacts visible from both ends.
      const task = await (
        await api(cookie, "/api/tasks", {
          method: "POST",
          body: {
            kind: "one_off",
            title: "飞书端派发共享任务",
            prompt: "处理资料",
            target_channel: "feishu",
            source_artifact_refs: [
              { artifact_id: published.artifact.id, version: published.revision.version },
            ],
          },
        })
      ).json<{ id: string }>();
      const detail = taskDetailSchema.parse(
        await (await api(cookie, `/api/tasks/${task.id}`)).json(),
      );
      expect(detail.task.target_channel).toBe("feishu");
      expect(detail.task.source_artifact_refs).toHaveLength(1);

      // Verify single dedupe + outbound record in channel_events (no second dedupe queue).
      const eventStats = await runInDurableObject(hub, async (_inst, state) => {
        const inbound = state.storage.sql
          .exec(
            `SELECT COUNT(*) AS cnt FROM channel_events WHERE channel = 'feishu' AND direction = 'inbound'`,
          )
          .one();
        const outbound = state.storage.sql
          .exec(
            `SELECT status FROM channel_events WHERE channel = 'feishu' AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1`,
          )
          .one();
        const roots = state.storage.sql
          .exec(`SELECT channel FROM channel_roots ORDER BY channel`)
          .toArray();
        return { inboundCnt: Number(inbound.cnt), outboundStatus: outbound.status, roots };
      });
      expect(eventStats.inboundCnt).toBe(1);
      expect(eventStats.outboundStatus).toBe("sent");
      expect(eventStats.roots).toEqual([{ channel: "feishu" }, { channel: "web" }]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("enforces fail-closed encrypted error paths, sender allowlist, and unified adapter registry invariants", async () => {
    const cookie = await login();

    // Registry contract: single root spec per channel + outbox target resolution.
    expect(getChannelRootSpec("web")).toMatchObject({
      channel: "web",
      taskId: "main",
      outboxChannel: "chat:web",
    });
    expect(getChannelRootSpec("feishu")).toMatchObject({
      channel: "feishu",
      taskId: "main:feishu",
      outboxChannel: "chat:feishu",
    });
    expect(getChannelAdapter("web").formatUserMessageBroadcast).toBeTypeOf("function");
    expect(getChannelAdapter("feishu").parseWebhook).toBeTypeOf("function");
    expect(resolveOutboxTargetChannel("chat:web")).toBe("web");
    expect(resolveOutboxTargetChannel("chat:feishu")).toBe("feishu");
    expect(resolveOutboxTargetChannel("task:t_123")).toBeNull();

    // Encrypted payload when encrypt_key is NOT configured -> fail closed 403.
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_no_enc",
        app_secret: "sec_no_enc",
        verification_token: "verify_no_enc",
        allowed_open_id: "ou_me",
      },
    });
    const missingKeyRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ encrypt: "not-decryptable-without-key" }),
      },
      bindings,
    );
    expect(missingKeyRes.status).toBe(403);

    // Configure encrypt_key and verify corrupt ciphertext fails closed with 403.
    const encryptKey = "enc_secret_corrupt_test";
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: { encrypt_key: encryptKey },
    });
    const badCipherRaw = JSON.stringify({ encrypt: "AAAA" });
    const ts = "1700000300";
    const nonce = "nonce_c";
    const badCipherSig = await signFeishuRawBody(badCipherRaw, ts, nonce, encryptKey);
    const corruptRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": ts,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": badCipherSig,
        },
        body: badCipherRaw,
      },
      bindings,
    );
    expect(corruptRes.status).toBe(403);

    // Unauthorized sender is ignored without polluting feishu history or channel_events.
    const unauthEvent = {
      schema: "2.0",
      header: {
        event_id: "evt_unauth_001",
        event_type: "im.message.receive_v1",
        token: "verify_no_enc",
      },
      event: {
        sender: { sender_id: { open_id: "ou_stranger" }, sender_type: "user" },
        message: {
          message_id: "om_unauth",
          chat_id: "oc_stranger",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "陌生人消息" }),
        },
      },
    };
    const unauthRaw = JSON.stringify({
      encrypt: await encryptFeishuPayload(unauthEvent, encryptKey),
    });
    const unauthSig = await signFeishuRawBody(unauthRaw, ts, nonce, encryptKey);
    const unauthRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": ts,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": unauthSig,
        },
        body: unauthRaw,
      },
      bindings,
    );
    expect(unauthRes.status).toBe(200);
    expect(await unauthRes.json()).toEqual({ ok: true, ignored: "unauthorized_sender" });

    const feishuHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=feishu")).json(),
    );
    expect(feishuHistory.user_messages).toHaveLength(0);
  });
});
