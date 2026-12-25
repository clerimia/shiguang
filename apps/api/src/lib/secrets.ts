import { base64UrlDecode, base64UrlEncode } from "./crypto";
import { ApiError } from "./errors";

const encoder = new TextEncoder();

async function encryptionKey(sessionSecret: string) {
  if (!sessionSecret) throw new ApiError(500, "CONFIG_ERROR", "请配置 SESSION_SECRET");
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
    ["encrypt", "decrypt"],
  );
}

export async function encryptSecret(plaintext: string, sessionSecret: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await encryptionKey(sessionSecret),
    encoder.encode(plaintext),
  );
  return `v1:${base64UrlEncode(iv)}:${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

export async function decryptSecret(ciphertext: string, sessionSecret: string) {
  try {
    const [version, nonce, payload, ...extra] = ciphertext.split(":");
    if (version !== "v1" || !nonce || !payload || extra.length) throw new Error();
    const iv = base64UrlDecode(nonce);
    if (iv.length !== 12) throw new Error();
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      await encryptionKey(sessionSecret),
      base64UrlDecode(payload),
    );
    return new TextDecoder().decode(plaintext);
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
