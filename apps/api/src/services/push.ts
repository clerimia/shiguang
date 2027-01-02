import {
  defaultNotificationPreferences,
  notificationForBriefing,
  type BriefingUpdatedEvent,
  type NotificationPayload,
  type NotificationPreferences,
  type PushSubscribeRequest,
} from "@shiguang/shared";
import type { Env } from "../env";
import { base64UrlDecode, base64UrlEncode } from "../lib/crypto";
import { isOutboundDeliveryDisabled } from "../lib/staging-safety";
import { deletePushSubscription, getPushSubscriptions } from "../durable/repos/push";
import type { SqliteDatabase } from "../durable/sqlite";

const encoder = new TextEncoder();
const ecdh = { name: "ECDH", namedCurve: "P-256" };
const fetchPush = (input: string, init: RequestInit) => globalThis.fetch(input, init);

export function vapidConfig(env: Env) {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();
  if (
    !publicKey ||
    !privateKey ||
    !subject ||
    !/^B[A-Za-z0-9_-]{86}$/.test(publicKey) ||
    !/^[A-Za-z0-9_-]{43}$/.test(privateKey) ||
    !/^(mailto:|https:\/\/)\S+$/i.test(subject)
  )
    return null;
  return { publicKey, privateKey, subject };
}

type VapidConfig = NonNullable<ReturnType<typeof vapidConfig>>;

const encodeJson = (value: unknown) => base64UrlEncode(encoder.encode(JSON.stringify(value)));

async function authorization(config: VapidConfig, endpoint: string) {
  const point = base64UrlDecode(config.publicKey);
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: config.privateKey,
      x: base64UrlEncode(point.slice(1, 33)),
      y: base64UrlEncode(point.slice(33)),
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = encodeJson({ typ: "JWT", alg: "ES256" });
  const claims = encodeJson({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: config.subject,
  });
  const token = header + "." + claims;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(token),
  );
  const signed = token + "." + base64UrlEncode(new Uint8Array(signature));
  return `vapid t=${signed}, k=${config.publicKey}`;
}

function concat(...parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

async function hkdf(input: ArrayBuffer, salt: Uint8Array, info: Uint8Array, bits: number) {
  const key = await crypto.subtle.importKey("raw", input, "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits);
}

async function encrypt(keys: PushSubscribeRequest["keys"], payload: NotificationPayload) {
  const receiver = base64UrlDecode(keys.p256dh);
  const peer = await crypto.subtle.importKey("raw", receiver, ecdh, false, []);
  const pair = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
  const sender = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const agreement = { name: "ECDH", public: peer };
  const secret = await crypto.subtle.deriveBits(agreement, pair.privateKey, 256);
  const info = concat(encoder.encode("WebPush: info\0"), receiver, sender);
  const ikm = await hkdf(secret, base64UrlDecode(keys.auth), info, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 128);
  const iv = await hkdf(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 96);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // RFC 8188: one final record, with no padding after its delimiter.
  const plaintext = concat(encoder.encode(JSON.stringify(payload)), Uint8Array.of(2));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = sender.length;
  return concat(header, sender, new Uint8Array(ciphertext));
}

export async function sendWebPush(
  config: VapidConfig,
  subscription: PushSubscribeRequest,
  payload: NotificationPayload,
  options?: { shouldStop?: () => boolean | Promise<boolean> },
): Promise<number | null> {
  const { endpoint, keys } = subscription;
  const [authHeader, body] = await Promise.all([
    authorization(config, endpoint),
    encrypt(keys, payload),
  ]);
  if (options?.shouldStop && (await options.shouldStop())) return null;
  const response = await fetchPush(endpoint, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      TTL: "3600",
    },
    body,
  });
  void response.body?.cancel().catch(() => {});
  return response.status;
}

export interface BriefingPushInput {
  db: SqliteDatabase;
  env: Env;
  event: BriefingUpdatedEvent;
  preferences?: NotificationPreferences;
  readPreferences?: () => Promise<NotificationPreferences>;
  shouldStop?: () => boolean | Promise<boolean>;
}

export interface BriefingPushResult {
  sent: number;
  skipped: boolean;
}

/** Send the same briefing payload used by the foreground Notification API. */
export async function sendBriefingPush({
  db,
  env,
  event,
  preferences: inputPreferences,
  readPreferences,
  shouldStop,
}: BriefingPushInput): Promise<BriefingPushResult> {
  if (isOutboundDeliveryDisabled(env)) return { sent: 0, skipped: true };
  if (shouldStop && (await shouldStop())) return { sent: 0, skipped: true };
  try {
    const preferences =
      readPreferences !== undefined
        ? await readPreferences()
        : (inputPreferences ?? defaultNotificationPreferences);
    if (shouldStop && (await shouldStop())) return { sent: 0, skipped: true };
    const payload = notificationForBriefing(event, preferences);
    if (!payload) return { sent: 0, skipped: true };
    const config = vapidConfig(env);
    if (!config) return { sent: 0, skipped: true };

    const subscriptions = await getPushSubscriptions(db);
    if (shouldStop && (await shouldStop())) return { sent: 0, skipped: true };
    let sent = 0;
    await Promise.all(
      subscriptions.map(async (subscription) => {
        if (shouldStop && (await shouldStop())) return;
        try {
          const status = await sendWebPush(config, subscription, payload, { shouldStop });
          if (status === null) return;
          if (status === 404 || status === 410) {
            if (shouldStop && (await shouldStop())) return;
            await deletePushSubscription(db, subscription.endpoint);
            return;
          }
          if (status >= 200 && status < 300) sent += 1;
        } catch {
          // A failed endpoint must not make the durable publication fail.
        }
      }),
    );
    return { sent, skipped: false };
  } catch {
    // Preference, subscription, and transport failures are advisory. The
    // briefing row and its WSS event have already been committed separately.
    return { sent: 0, skipped: true };
  }
}

export const sendBriefingNotification = sendBriefingPush;
