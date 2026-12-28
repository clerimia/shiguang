import type { Env } from "../env";
import { base64UrlDecode, base64UrlEncode } from "./crypto";
import { ApiError } from "./errors";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const KEY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
export const DEFAULT_DATA_KEY_ID = "k1";
export const DEV_FALLBACK_KEY_ID = "dev-session";

export type DataKeyEnv = Pick<
  Env,
  | "APP_ENV"
  | "DATA_ENCRYPTION_KEY"
  | "DATA_ENCRYPTION_KEY_ID"
  | "DATA_ENCRYPTION_KEYRING"
  | "SESSION_SECRET"
>;

export interface DataKeyring {
  activeKeyId: string;
  keys: Record<string, string>;
  usingDevFallback: boolean;
}

export interface CiphertextEnvelope {
  format: "v1" | "v2";
  keyId: string | null;
  iv: Uint8Array;
  payload: Uint8Array;
}

export interface DecryptSecretOptions {
  expectedKeyId?: string;
  legacySessionSecret?: string;
}

export const isDevOrTestEnv = (env: Pick<Env, "APP_ENV">): boolean =>
  env.APP_ENV === "development" || env.APP_ENV === "test";

function parseKeyringJson(raw: string | undefined): Record<string, string> {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ApiError(500, "CONFIG_ERROR", "DATA_ENCRYPTION_KEYRING 配置无效");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(500, "CONFIG_ERROR", "DATA_ENCRYPTION_KEYRING 配置无效");
  }
  const result: Record<string, string> = {};
  for (const [keyId, value] of Object.entries(parsed)) {
    if (!KEY_ID_PATTERN.test(keyId) || typeof value !== "string" || !value.trim()) {
      throw new ApiError(500, "CONFIG_ERROR", "DATA_ENCRYPTION_KEYRING 配置无效");
    }
    result[keyId] = value.trim();
  }
  return result;
}

function isKeyringObject(value: DataKeyEnv | DataKeyring): value is DataKeyring {
  return (
    typeof value === "object" &&
    value !== null &&
    "activeKeyId" in value &&
    "keys" in value &&
    typeof value.activeKeyId === "string" &&
    typeof value.keys === "object" &&
    value.keys !== null
  );
}

/**
 * Resolve the active data encryption key and historical decryption keyring.
 * Production (including unset APP_ENV) NEVER silently falls back to SESSION_SECRET or APP_PASSCODE.
 */
export function resolveDataKeyring(env: DataKeyEnv): DataKeyring {
  const rawKeyId = env.DATA_ENCRYPTION_KEY_ID?.trim();
  if (rawKeyId && !KEY_ID_PATTERN.test(rawKeyId)) {
    throw new ApiError(500, "CONFIG_ERROR", "DATA_ENCRYPTION_KEY_ID 格式无效");
  }
  const requestedActiveId = rawKeyId || DEFAULT_DATA_KEY_ID;
  const keys = parseKeyringJson(env.DATA_ENCRYPTION_KEYRING);
  const primarySecret = env.DATA_ENCRYPTION_KEY?.trim();

  if (primarySecret) {
    const existing = keys[requestedActiveId];
    if (existing !== undefined && existing !== primarySecret) {
      throw new ApiError(
        500,
        "CONFIG_ERROR",
        "DATA_ENCRYPTION_KEY 与 DATA_ENCRYPTION_KEYRING 中的同版本密钥冲突",
      );
    }
    keys[requestedActiveId] = primarySecret;
    return { activeKeyId: requestedActiveId, keys, usingDevFallback: false };
  }

  if (rawKeyId && keys[requestedActiveId]) {
    return { activeKeyId: requestedActiveId, keys, usingDevFallback: false };
  }

  if (isDevOrTestEnv(env)) {
    const fallback = env.SESSION_SECRET?.trim();
    if (fallback) {
      keys[DEV_FALLBACK_KEY_ID] = fallback;
      return { activeKeyId: DEV_FALLBACK_KEY_ID, keys, usingDevFallback: true };
    }
  }

  throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 DATA_ENCRYPTION_KEY");
}

export function isDataKeyConfigured(env: DataKeyEnv): boolean {
  try {
    resolveDataKeyring(env);
    return true;
  } catch {
    return false;
  }
}

export function parseCiphertextEnvelope(ciphertext: string): CiphertextEnvelope | null {
  if (!ciphertext || typeof ciphertext !== "string") return null;
  const parts = ciphertext.split(":");
  if (parts[0] === "v2") {
    if (parts.length !== 4) return null;
    const [, keyId, nonce, payloadB64] = parts;
    if (!keyId || !KEY_ID_PATTERN.test(keyId) || !nonce || !payloadB64) return null;
    try {
      const iv = base64UrlDecode(nonce);
      const payload = base64UrlDecode(payloadB64);
      if (iv.length !== 12 || payload.length < 16) return null;
      return { format: "v2", keyId, iv, payload };
    } catch {
      return null;
    }
  }
  if (parts[0] === "v1") {
    if (parts.length !== 3) return null;
    const [, nonce, payloadB64] = parts;
    if (!nonce || !payloadB64) return null;
    try {
      const iv = base64UrlDecode(nonce);
      const payload = base64UrlDecode(payloadB64);
      if (iv.length !== 12 || payload.length < 16) return null;
      return { format: "v1", keyId: null, iv, payload };
    } catch {
      return null;
    }
  }
  return null;
}

async function deriveAesGcmKeyV2(secret: string, keyId: string, usage: "encrypt" | "decrypt") {
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("shiguang:data:v2"),
      info: encoder.encode(`shiguang:secret:${keyId}`),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

async function deriveAesGcmKeyV1Legacy(sessionSecret: string) {
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(sessionSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("shiguang:owner:v1"),
      info: encoder.encode("settings:api-key"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
}

function getKeyring(envOrKeyring: DataKeyEnv | DataKeyring): DataKeyring {
  return isKeyringObject(envOrKeyring) ? envOrKeyring : resolveDataKeyring(envOrKeyring);
}

export async function encryptSecret(
  plaintext: string,
  envOrKeyring: DataKeyEnv | DataKeyring,
): Promise<string> {
  const keyring = getKeyring(envOrKeyring);
  const secret = keyring.keys[keyring.activeKeyId];
  if (!secret) {
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 DATA_ENCRYPTION_KEY");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(`v2:${keyring.activeKeyId}`);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    await deriveAesGcmKeyV2(secret, keyring.activeKeyId, "encrypt"),
    encoder.encode(plaintext),
  );
  return `v2:${keyring.activeKeyId}:${base64UrlEncode(iv)}:${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

export async function decryptSecret(
  ciphertext: string,
  envOrKeyring: DataKeyEnv | DataKeyring,
  options: DecryptSecretOptions = {},
): Promise<string> {
  const keyring = getKeyring(envOrKeyring);
  const envelope = parseCiphertextEnvelope(ciphertext);
  if (!envelope) {
    throw new ApiError(409, "SECRET_DECRYPT_FAILED", "配置密钥无法解密，请重新录入或清除密钥。");
  }

  if (envelope.format === "v2") {
    const keyId = envelope.keyId!;
    if (options.expectedKeyId && keyId !== options.expectedKeyId) {
      throw new ApiError(409, "SECRET_DECRYPT_FAILED", "配置密钥无法解密，请重新录入或清除密钥。");
    }
    const secret = keyring.keys[keyId];
    if (!secret) {
      throw new ApiError(409, "SECRET_DECRYPT_FAILED", "配置密钥无法解密，请重新录入或清除密钥。");
    }
    try {
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: envelope.iv, additionalData: encoder.encode(`v2:${keyId}`) },
        await deriveAesGcmKeyV2(secret, keyId, "decrypt"),
        envelope.payload,
      );
      return decoder.decode(plaintext);
    } catch {
      throw new ApiError(409, "SECRET_DECRYPT_FAILED", "配置密钥无法解密，请重新录入或清除密钥。");
    }
  }

  // Legacy v1 format has no keyId; never decrypt silently in production.
  const legacySecret =
    options.legacySessionSecret?.trim() ||
    (keyring.usingDevFallback && !isKeyringObject(envOrKeyring)
      ? envOrKeyring.SESSION_SECRET?.trim()
      : undefined);
  if (!legacySecret || options.expectedKeyId) {
    throw new ApiError(409, "SECRET_DECRYPT_FAILED", "配置密钥无法解密，请重新录入或清除密钥。");
  }
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: envelope.iv },
      await deriveAesGcmKeyV1Legacy(legacySecret),
      envelope.payload,
    );
    return decoder.decode(plaintext);
  } catch {
    throw new ApiError(409, "SECRET_DECRYPT_FAILED", "配置密钥无法解密，请重新录入或清除密钥。");
  }
}

export function maskSecret(plaintext: string) {
  if (plaintext.length <= 8) return "****";
  return (plaintext.startsWith("sk-") ? "sk-" : "") + "..." + plaintext.slice(-4);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const buf = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}
