import { memberIdSchema } from "@shiguang/shared";
import { base64UrlDecode, base64UrlEncode, sign, verify } from "./crypto";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SESSION_COOKIE = "shiguang_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 90;
export const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

export interface SessionPayload {
  sub: string;
  ver: number;
  iat: number;
  exp: number;
}

export const issueSessionToken = async (
  secret: string,
  sub: string,
  ver: number,
  now = Date.now(),
): Promise<string> => {
  const payload: SessionPayload = { sub, ver, iat: now, exp: now + SESSION_TTL_SECONDS * 1000 };
  const encoded = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  return `${encoded}.${await sign(encoded, secret)}`;
};

export const verifySessionToken = async (
  token: string | undefined,
  secret: string,
  now = Date.now(),
): Promise<SessionPayload | null> => {
  if (!token) return null;
  const [encoded, signature, ...extra] = token.split(".");
  if (!encoded || !signature || extra.length || !(await verify(encoded, signature, secret)))
    return null;
  try {
    const payload = JSON.parse(decoder.decode(base64UrlDecode(encoded))) as SessionPayload;
    if (
      !memberIdSchema.safeParse(payload.sub).success ||
      !Number.isSafeInteger(payload.ver) ||
      payload.ver < 1 ||
      !Number.isSafeInteger(payload.iat) ||
      payload.iat > now ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= now
    )
      return null;
    return payload;
  } catch {
    return null;
  }
};
