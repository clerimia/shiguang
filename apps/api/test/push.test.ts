import {
  defaultNotificationPreferences,
  pushConfigSchema,
  type MessagePart,
  type TriggerType,
} from "@shiguang/shared";
import { env, evictDurableObject, runInDurableObject, reset } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPushSubscriptions } from "../src/durable/repos/push";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { base64UrlDecode, base64UrlEncode } from "../src/lib/crypto";
import { sendWebPush, vapidConfig } from "../src/services/push";

const bindings = env as unknown as Env;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const enabled = { ...defaultNotificationPreferences, enabled: true };
const endpoint = "https://push.example.test/sub/";
const ecdh = { name: "ECDH", namedCurve: "P-256" };

async function fixture() {
  const signing = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", signing.privateKey)) as JsonWebKey;
  const raw = async (key: CryptoKey) =>
    base64UrlEncode(new Uint8Array((await crypto.subtle.exportKey("raw", key)) as ArrayBuffer));
  const receiver = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
  const keys = {
    p256dh: await raw(receiver.publicKey),
    auth: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
  };
  const vapid = {
    VAPID_PRIVATE_KEY: jwk.d!,
    VAPID_PUBLIC_KEY: await raw(signing.publicKey),
    VAPID_SUBJECT: "mailto:test@example.test",
  };
  return { vapid, signing, receiver, keys };
}

beforeEach(async () => {
  await reset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("persists preferences and the ten latest distinct devices, returning only the public config", async () => {
  const { vapid, keys } = await fixture();
  const login = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passcode: bindings.APP_PASSCODE }),
    },
    bindings,
  );
  expect(login.status).toBe(200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const request = async (path: string, method = "GET", body?: unknown, config = bindings) => {
    const response = await app.request(
      "/api/" + path,
      {
        method,
        headers: { cookie, "Content-Type": "application/json", "User-Agent": "test browser" },
        body: JSON.stringify(body),
      },
      config,
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  const initial = await request("push/config");
  expect(initial).toEqual({
    vapid_configured: false,
    vapid_public_key: null,
    preferences: defaultNotificationPreferences,
    subscription_count: 0,
  });
  const configured = await request("push/config", "GET", undefined, { ...bindings, ...vapid });
  expect(configured).toEqual({
    ...pushConfigSchema.parse(initial),
    vapid_configured: true,
    vapid_public_key: vapid.VAPID_PUBLIC_KEY,
  });
  const preferences = {
    enabled: true,
    categories: { approval: true, proactive: false, briefing: false },
  };
  await request("push/preferences", "PUT", preferences);
  for (let id = 0; id < 11; id++) {
    expect(await request("push/subscribe", "POST", { endpoint: endpoint + id, keys })).toEqual({
      subscription_count: Math.min(10, id + 1),
    });
  }
  const updated = (await fixture()).keys;
  expect(
    await request("push/subscribe", "POST", { endpoint: endpoint + 1, keys: updated }),
  ).toEqual({ subscription_count: 10 });
  const { me } = (await request("bootstrap")) as { me: { id: string } };
  const hub = getHub(bindings, me.id);
  await evictDurableObject(hub);
  expect(await request("push/config")).toMatchObject({ preferences, subscription_count: 10 });
  const devices = await runInDurableObject(hub, (instance) => getPushSubscriptions(instance["db"]));
  expect(devices.some((item) => item.endpoint === endpoint + 0)).toBe(false);
  expect(devices.at(-1)).toEqual({
    endpoint: endpoint + 1,
    keys: updated,
    user_agent: "test browser",
    created_at: expect.any(String),
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await request("push/subscribe", "DELETE", { endpoint: endpoint + 1 })).toEqual({
      subscription_count: 9,
    });
  }
});

function stubPush(status: (url: string) => number) {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", function (this: unknown, url: string, init: RequestInit) {
    if (this !== globalThis) throw new TypeError("Illegal invocation");
    const request = new Request(url, init);
    requests.push(request);
    return Promise.resolve(new Response(null, { status: status(url) }));
  });
  return requests;
}

it("verifies the ES256 VAPID token and decrypts a single aes128gcm record as the recipient", async () => {
  const { vapid, keys, receiver, signing } = await fixture();
  const requests = stubPush(() => 201);
  const payload = { title: "拾光", body: "今日简报已送达", tag: "test", url: "/briefing" };
  const config = vapidConfig({ ...bindings, ...vapid })!;
  expect(await sendWebPush(config, { endpoint, keys }, payload)).toBe(201);
  const request = requests[0]!;
  expect(request.method).toBe("POST");
  expect(request.redirect).toBe("manual");
  expect(request.headers.get("Content-Encoding")).toBe("aes128gcm");
  const auth = request.headers.get("Authorization")!;
  expect(auth).toMatch(/^vapid t=/);
  const [token, publicKey] = auth.slice(8).split(", k=");
  expect(publicKey).toBe(vapid.VAPID_PUBLIC_KEY);
  const [header, claims, signature] = token!.split(".");
  const decode = (input: string) => JSON.parse(decoder.decode(base64UrlDecode(input)));
  expect(decode(header!)).toEqual({ alg: "ES256", typ: "JWT" });
  const content = decode(claims!);
  expect(content).toMatchObject({ aud: new URL(endpoint).origin, sub: vapid.VAPID_SUBJECT });
  expect(content.exp).toBeGreaterThan(Date.now() / 1000);
  expect(content.exp).toBeLessThan(Date.now() / 1000 + 86400);
  expect(
    await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      signing.publicKey,
      base64UrlDecode(signature!),
      encoder.encode(header + "." + claims),
    ),
  ).toBe(true);

  const bytes = new Uint8Array(await request.arrayBuffer());
  expect(new DataView(bytes.buffer).getUint32(16)).toBe(4096);
  expect(bytes[20]).toBe(65);
  const sender = bytes.slice(21, 86);
  const peer = await crypto.subtle.importKey("raw", sender, ecdh, false, []);
  const agreement = { name: "ECDH", public: peer };
  const shared = await crypto.subtle.deriveBits(agreement, receiver.privateKey, 256);
  const derive = async (secret: ArrayBuffer, salt: Uint8Array, info: Uint8Array, bits: number) => {
    const input = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
    return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, input, bits);
  };
  const info = Uint8Array.of(
    ...encoder.encode("WebPush: info\0"),
    ...base64UrlDecode(keys.p256dh),
    ...sender,
  );
  const ikm = await derive(shared, base64UrlDecode(keys.auth), info, 256);
  const salt = bytes.slice(0, 16);
  const key = await derive(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 128);
  const iv = await derive(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 96);
  const aes = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aes, bytes.slice(86));
  expect(decoder.decode(plain)).toBe(JSON.stringify(payload) + "\x02");
});

it("posts only opted-in alerts once and removes only expired endpoints after delivery", async () => {
  const { vapid, keys } = await fixture();
  const hub = getHub(bindings, crypto.randomUUID());
  const requests = stubPush((url) => {
    if (url.endsWith("network")) throw new Error("private endpoint");
    return Number(url.split("/").pop());
  });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await runInDurableObject(hub, async (instance, state) => {
    const original = instance["env"];
    Object.defineProperty(instance, "env", {
      value: { ...original, ...vapid },
      configurable: true,
    });
    const pending = vi.spyOn(state, "waitUntil");
    const post = async (
      trigger_type: TriggerType,
      parts: MessagePart[],
      notified = true,
      runAnswerId?: string,
    ) => {
      const result = await instance["postMessage"]({
        channel: "chat",
        parts,
        notified,
        isFinal: true,
        runAnswerId,
        lineage: {
          turn_id: "turn",
          trigger_type,
          trigger_source: trigger_type === "corridor_handoff" ? "corridor" : "test",
          origin_message_id: null,
          is_final: true,
        },
      });
      await Promise.all(pending.mock.calls.map(([work]) => work));
      return result;
    };
    try {
      const text: MessagePart[] = [{ type: "text", text: "private" }];
      for (const code of [404, 410, 503, "network", 201]) {
        await instance.subscribePush({ endpoint: endpoint + code, keys }, "test");
      }
      await post("routine_schedule", text);
      await instance.updateNotificationPreferences(enabled);
      await instance.createCorridorAtom({ content: "capture" });
      await post("corridor_handoff", text);
      await post("background_task", text, false);
      await post("dreaming", text);
      await post("user_message", text);
      expect(requests).toHaveLength(0);
      const saved = await post("follow_up_timer", text, true, "timer");
      expect(saved.parts).toEqual(text);
      expect(requests).toHaveLength(5);
      expect((await getPushSubscriptions(instance["db"])).map((item) => item.endpoint)).toEqual([
        endpoint + 503,
        endpoint + "network",
        endpoint + 201,
      ]);
      await post("follow_up_timer", text, true, "timer");
      expect(requests).toHaveLength(5);
      await post("user_message", [
        {
          type: "approval_request",
          status: "pending",
          tool_name: "send_email",
          workflow_id: null,
          approval_id: "approval",
          editable_fields: [],
          expires_at: new Date(Date.now() + 60000).toISOString(),
        },
      ]);
      await post("dreaming", [
        { type: "briefing", date: "2026-12-19", highlights: [], pending_reminders: [] },
      ]);
      await post("routine_schedule", text);
      expect(requests).toHaveLength(14);
      await instance.updateNotificationPreferences({
        ...enabled,
        categories: { approval: true, briefing: true, proactive: false },
      });
      await post("routine_schedule", text);
      expect(requests).toHaveLength(14);
      expect(JSON.stringify(warning.mock.calls)).not.toContain("private");

      await instance.updateNotificationPreferences(enabled);
      let release!: (response: Response) => void;
      const delayed = new Promise<Response>((resolve) => {
        release = resolve;
      });
      const send = vi.fn(() => delayed);
      vi.stubGlobal("fetch", send);
      const returned = await instance["postMessage"]({
        channel: "chat",
        parts: text,
        notified: true,
        isFinal: true,
        lineage: {
          turn_id: "turn",
          trigger_type: "background_task",
          trigger_source: "test",
          origin_message_id: null,
          is_final: true,
        },
      });
      expect(returned.parts).toEqual(text);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
      const renewed = (await fixture()).keys;
      await instance.subscribePush({ endpoint: endpoint + 201, keys: renewed }, "renewed");
      release(new Response(null, { status: 410 }));
      await Promise.all(pending.mock.calls.map(([work]) => work));
      expect(await getPushSubscriptions(instance["db"])).toMatchObject([{ keys: renewed }]);
    } finally {
      Object.defineProperty(instance, "env", { value: original });
      pending.mockRestore();
    }
  });
});
