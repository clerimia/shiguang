import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatHistoryResponseSchema } from "@shiguang/shared";
import { claimInboundChannelEvent, updateChannelEventStatus } from "../src/durable/repos/channels";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";

const bindings = env as unknown as Env;
const encoder = new TextEncoder();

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

const makeDmEvent = (overrides: {
  eventId?: string;
  messageId?: string;
  chatId?: string;
  chatType?: string | null;
  senderType?: string | null;
  openId?: string | null;
  token?: string;
  text?: string;
  messageType?: string;
}) => ({
  schema: "2.0",
  header: {
    event_id: overrides.eventId ?? "evt_dm_default",
    event_type: "im.message.receive_v1",
    token: overrides.token ?? "tok_verify_37",
  },
  event: {
    sender: {
      ...(overrides.openId !== null
        ? { sender_id: { open_id: overrides.openId ?? "ou_owner_37" } }
        : { sender_id: {} }),
      ...(overrides.senderType !== null ? { sender_type: overrides.senderType ?? "user" } : {}),
    },
    message: {
      message_id: overrides.messageId ?? "om_dm_default",
      chat_id: overrides.chatId ?? "oc_dm_37",
      ...(overrides.chatType !== null ? { chat_type: overrides.chatType ?? "p2p" } : {}),
      message_type: overrides.messageType ?? "text",
      content: JSON.stringify({ text: overrides.text ?? "主人私聊测试内容" }),
    },
  },
});

const postSigned = async (
  rawBody: string,
  encryptKey: string,
  ts = "1700001000",
  nonce = "nonce_37",
) => {
  const sig = await signFeishuRawBody(rawBody, ts, nonce, encryptKey);
  return app.request(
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
};

beforeEach(async () => {
  await reset();
});

describe("Ticket #37: Feishu reliable inbound & single-owner verification", () => {
  it("rejects disabled or incompletely configured channel and distinguishes url_verification from business events", async () => {
    const cookie = await login();

    // 1. Unconfigured / disabled by default -> 403 for both challenge & business event.
    const unconfChallenge = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", token: "anything", challenge: "c1" }),
      },
      bindings,
    );
    expect(unconfChallenge.status).toBe(403);

    const unconfEvent = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(makeDmEvent({ eventId: "evt_unconf" })),
      },
      bindings,
    );
    expect(unconfEvent.status).toBe(403);

    // 2. Enabled=false with full secrets -> still 403.
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: false,
        app_id: "cli_37",
        app_secret: "sec_37_secret",
        verification_token: "tok_verify_37",
        encrypt_key: "enc_key_37",
        allowed_open_id: "ou_owner_37",
      },
    });
    const disabledRaw = JSON.stringify({
      encrypt: await encryptFeishuPayload(
        { type: "url_verification", token: "tok_verify_37", challenge: "c_disabled" },
        "enc_key_37",
      ),
    });
    expect((await postSigned(disabledRaw, "enc_key_37")).status).toBe(403);

    // 3. Enabled=true without verification_token or encrypt_key -> fail closed 403 (never fail open).
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        verification_token: "",
        encrypt_key: "",
      },
    });
    const noAuthChallenge = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", challenge: "c_no_auth" }),
      },
      bindings,
    );
    expect(noAuthChallenge.status).toBe(403);

    // 4. Enabled=true with token + encrypt_key, but missing allowed_open_id:
    //    url_verification succeeds for console setup; business event is rejected (403).
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_37",
        app_secret: "sec_37_secret",
        verification_token: "tok_verify_37",
        encrypt_key: "enc_key_37",
        allowed_open_id: "",
      },
    });
    const setupChallengeRaw = JSON.stringify({
      encrypt: await encryptFeishuPayload(
        { type: "url_verification", token: "tok_verify_37", challenge: "c_setup_ok" },
        "enc_key_37",
      ),
    });
    const setupChallengeRes = await postSigned(setupChallengeRaw, "enc_key_37");
    expect(setupChallengeRes.status).toBe(200);
    expect(await setupChallengeRes.json()).toEqual({ challenge: "c_setup_ok" });

    const missingOwnerRaw = JSON.stringify({
      encrypt: await encryptFeishuPayload(makeDmEvent({ eventId: "evt_no_owner" }), "enc_key_37"),
    });
    const missingOwnerRes = await postSigned(missingOwnerRaw, "enc_key_37");
    expect(missingOwnerRes.status).toBe(403);

    // Plaintext downgrade when encrypt_key is configured MUST be rejected even with valid signature.
    const plainDowngradeRaw = JSON.stringify(makeDmEvent({ eventId: "evt_downgrade" }));
    const plainDowngradeRes = await postSigned(plainDowngradeRaw, "enc_key_37");
    expect(plainDowngradeRes.status).toBe(403);

    // Wrong inner verification token even inside validly signed encrypted envelope -> 403.
    const wrongTokRaw = JSON.stringify({
      encrypt: await encryptFeishuPayload(
        makeDmEvent({ eventId: "evt_wrong_tok", token: "bad_tok" }),
        "enc_key_37",
      ),
    });
    const wrongTokRes = await postSigned(wrongTokRaw, "enc_key_37");
    expect(wrongTokRes.status).toBe(403);
    const wrongTokBody = await wrongTokRes.text();
    expect(wrongTokBody).not.toContain("tok_verify_37");
    expect(wrongTokBody).not.toContain("enc_key_37");
    expect(wrongTokBody).not.toContain("主人私聊测试内容");

    // Missing app_secret with allowed_open_id set -> business event rejected (403).
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        app_secret: "",
        allowed_open_id: "ou_owner_37",
      },
    });
    const noSecretEvtRaw = JSON.stringify({
      encrypt: await encryptFeishuPayload(makeDmEvent({ eventId: "evt_no_secret" }), "enc_key_37"),
    });
    expect((await postSigned(noSecretEvtRaw, "enc_key_37")).status).toBe(403);
  });

  it("verifies signature over exact rawBody (whitespace-sensitive) and blocks group, app, missing chat_type, and missing sender", async () => {
    const cookie = await login();
    const encryptKey = "enc_key_strict_37";
    const verificationToken = "tok_verify_37";
    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_37",
        app_secret: "sec_37_secret",
        verification_token: verificationToken,
        encrypt_key: encryptKey,
        allowed_open_id: "ou_owner_37",
      },
    });

    // Non-canonical JSON whitespace: signature MUST match rawBody bytes, not JSON.stringify().
    const validEnc = await encryptFeishuPayload(
      { type: "url_verification", token: verificationToken, challenge: "c_whitespace" },
      encryptKey,
    );
    const spacedRaw = `{  "encrypt" :  "${validEnc}"  }`;
    const okSpaced = await postSigned(spacedRaw, encryptKey);
    expect(okSpaced.status).toBe(200);
    expect(await okSpaced.json()).toEqual({ challenge: "c_whitespace" });

    // Signing JSON.stringify form against spacedRaw body MUST fail (403).
    const canonicalSig = await signFeishuRawBody(
      JSON.stringify({ encrypt: validEnc }),
      "1700001000",
      "nonce_37",
      encryptKey,
    );
    const mismatchSigRes = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": "1700001000",
          "x-lark-request-nonce": "nonce_37",
          "x-lark-signature": canonicalSig,
        },
        body: spacedRaw,
      },
      bindings,
    );
    expect(mismatchSigRes.status).toBe(403);

    // Every non-owner / non-p2p / non-user / missing-chat_type / missing-open_id event is blocked.
    const blockedCases = [
      makeDmEvent({ eventId: "evt_grp", chatType: "group" }),
      makeDmEvent({ eventId: "evt_topic", chatType: "topic" }),
      makeDmEvent({ eventId: "evt_no_chattype", chatType: null }),
      makeDmEvent({ eventId: "evt_app", senderType: "app" }),
      makeDmEvent({ eventId: "evt_no_sendertype", senderType: null }),
      makeDmEvent({ eventId: "evt_other_user", openId: "ou_other" }),
      makeDmEvent({ eventId: "evt_missing_openid", openId: null }),
      makeDmEvent({ eventId: "evt_image", messageType: "image" }),
    ];

    for (const evt of blockedCases) {
      const raw = JSON.stringify({ encrypt: await encryptFeishuPayload(evt, encryptKey) });
      const res = await postSigned(raw, encryptKey);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, ignored: expect.anything() });
    }

    const hub = getHub(bindings);
    const counts = await runInDurableObject(hub, async (_inst, state) => {
      const row = state.storage.sql
        .exec(`SELECT COUNT(*) AS cnt FROM channel_events WHERE channel = 'feishu'`)
        .one();
      return Number(row.cnt);
    });
    expect(counts).toBe(0);

    const feishuHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=feishu")).json(),
    );
    const webHistory = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history?channel=web")).json(),
    );
    expect(feishuHistory.user_messages).toHaveLength(0);
    expect(webHistory.user_messages).toHaveLength(0);
  });

  it("handles concurrent duplicates, failed-event reclaim, stale in-flight recovery, response loss, and keeps raw text/secrets out of channel_events", async () => {
    const cookie = await login();
    const hub = getHub(bindings);
    const encryptKey = "enc_key_reliable_37";
    const verificationToken = "tok_verify_secret_37";
    const appSecret = "sec_app_secret_37";
    const rawSecretText = "机密私聊正文_DO_NOT_LEAK_37";

    await api(cookie, "/api/settings/capabilities/feishu", {
      method: "PUT",
      body: {
        enabled: true,
        app_id: "cli_37",
        app_secret: appSecret,
        verification_token: verificationToken,
        encrypt_key: encryptKey,
        allowed_open_id: "ou_owner_37",
      },
    });

    // Mock outbound Feishu API calls (no live network).
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "t_mock_37", expire: 7200 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("open.feishu.cn/open-apis/im/v1/messages")) {
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_out_37" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      // 1. Concurrent duplicate delivery (4 parallel calls for same event_id).
      const evt = makeDmEvent({
        eventId: "evt_concurrent_37",
        token: verificationToken,
        text: rawSecretText,
      });
      const raw = JSON.stringify({ encrypt: await encryptFeishuPayload(evt, encryptKey) });
      const responses = await Promise.all([
        postSigned(raw, encryptKey),
        postSigned(raw, encryptKey),
        postSigned(raw, encryptKey),
        postSigned(raw, encryptKey),
      ]);
      const bodies = await Promise.all(
        responses.map((r) => r.json() as Promise<Record<string, unknown>>),
      );
      expect(responses.every((r) => r.status === 200)).toBe(true);
      expect(bodies.filter((b) => b.accepted === true)).toHaveLength(1);
      expect(bodies.filter((b) => b.deduplicated === true)).toHaveLength(3);

      // 2. Simulated response loss after durable commit -> retry returns deduplicated=true.
      const lostRetry = await postSigned(raw, encryptKey);
      expect(lostRetry.status).toBe(200);
      expect(await lostRetry.json()).toMatchObject({ ok: true, deduplicated: true });

      // 3. Failed event MUST be reclaimable on retry (instead of silently dropped as deduplicated).
      const failEvt = makeDmEvent({
        eventId: "evt_retry_after_fail_37",
        messageId: "om_fail_37",
        token: verificationToken,
        text: "失败后可重领的消息",
      });
      const failRaw = JSON.stringify({
        encrypt: await encryptFeishuPayload(failEvt, encryptKey),
      });

      await runInDurableObject(hub, async (_inst, state) => {
        const db = {
          exec: async (sql: string) => {
            state.storage.sql.exec(sql);
          },
          run: async (sql: string, ...args: unknown[]) => {
            state.storage.sql.exec(sql, ...args);
          },
          runCounted: async (sql: string, ...args: unknown[]) =>
            state.storage.sql.exec(sql, ...args).rowsWritten,
          get: async <T>(sql: string, ...args: unknown[]) =>
            (state.storage.sql.exec(sql, ...args).toArray()[0] as T | undefined) ?? undefined,
          all: async <T>(sql: string, ...args: unknown[]) =>
            state.storage.sql.exec(sql, ...args).toArray() as T[],
          transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
        };
        const claimed = await claimInboundChannelEvent(
          db as never,
          {
            channel: "feishu",
            externalEventId: "evt_retry_after_fail_37",
            chatId: "oc_dm_37",
            senderId: "ou_owner_37",
            messageId: "om_fail_37",
            payload: { event_type: "im.message.receive_v1" },
          },
          1000,
        );
        expect(claimed.claimed).toBe(true);
        await updateChannelEventStatus(db as never, claimed.id, "failed", "DISPATCH_FAILED", 1001);
      });

      const reclaimedRes = await postSigned(failRaw, encryptKey);
      expect(reclaimedRes.status).toBe(200);
      expect(await reclaimedRes.json()).toMatchObject({ ok: true, accepted: true });

      // After reclaim succeeds, another duplicate is deduplicated.
      const afterReclaimDup = await postSigned(failRaw, encryptKey);
      expect(afterReclaimDup.status).toBe(200);
      expect(await afterReclaimDup.json()).toMatchObject({ ok: true, deduplicated: true });

      // 4. Stale in-flight 'received' event (simulating DO crash/restart mid-flight) can be reclaimed.
      const crashEvt = makeDmEvent({
        eventId: "evt_stale_received_37",
        messageId: "om_stale_37",
        token: verificationToken,
        text: "重启后恢复的消息",
      });
      const crashRaw = JSON.stringify({
        encrypt: await encryptFeishuPayload(crashEvt, encryptKey),
      });
      await runInDurableObject(hub, async (_inst, state) => {
        state.storage.sql.exec(
          `INSERT INTO channel_events
            (id, channel, external_event_id, direction, chat_id, sender_id, message_id,
             outbox_id, payload_json, status, error, created_at, updated_at)
           VALUES ('chev_stale_37', 'feishu', 'evt_stale_received_37', 'inbound', 'oc_dm_37',
                   'ou_owner_37', 'om_stale_37', NULL, '{}', 'received', NULL, 1000, 1000)`,
        );
      });
      const staleRetryRes = await postSigned(crashRaw, encryptKey);
      expect(staleRetryRes.status).toBe(200);
      expect(await staleRetryRes.json()).toMatchObject({ ok: true, accepted: true });

      // 5. Verify exact isolation (0 leaked into web) and exact counts (3 inbound rows, all processed).
      const webHistory = chatHistoryResponseSchema.parse(
        await (await api(cookie, "/api/chat/history?channel=web")).json(),
      );
      const feishuHistory = chatHistoryResponseSchema.parse(
        await (await api(cookie, "/api/chat/history?channel=feishu")).json(),
      );
      expect(webHistory.user_messages).toHaveLength(0);
      expect(feishuHistory.user_messages.map((m) => m.content)).toEqual(
        expect.arrayContaining([rawSecretText, "失败后可重领的消息", "重启后恢复的消息"]),
      );
      expect(feishuHistory.user_messages).toHaveLength(3);

      // 6. Verify ZERO raw message text or credentials stored in channel_events.payload_json / error.
      const dbEvents = await runInDurableObject(hub, async (_inst, state) => {
        return state.storage.sql
          .exec(
            `SELECT external_event_id, status, payload_json, error FROM channel_events
              WHERE channel = 'feishu' AND direction = 'inbound' ORDER BY external_event_id`,
          )
          .toArray();
      });
      expect(dbEvents).toHaveLength(3);
      for (const row of dbEvents) {
        expect(row.status).toBe("processed");
        const dump = `${String(row.payload_json ?? "")} ${String(row.error ?? "")}`;
        expect(dump).not.toContain(rawSecretText);
        expect(dump).not.toContain(verificationToken);
        expect(dump).not.toContain(encryptKey);
        expect(dump).not.toContain(appSecret);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
