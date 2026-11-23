import { base64UrlDecode, base64UrlEncode, sign, verify } from "./crypto";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SESSION_COOKIE = "shiguang_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

interface SessionPayload {
  sub: "owner";
  iat: number;
  exp: number;
}

export const issueSessionToken = async (secret: string, now = Date.now()): Promise<string> => {
  const payload: SessionPayload = {
    sub: "owner",
    iat: now,
    exp: now + SESSION_TTL_SECONDS * 1000,
  };
  const encoded = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = await sign(encoded, secret);
  return `${encoded}.${signature}`;
};

export const verifySessionToken = async (
  token: string | undefined,
  secret: string,
  now = Date.now(),
): Promise<boolean> => {
  if (!token) return false;
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return false;
  if (!(await verify(encoded, signature, secret))) return false;
  try {
    const payload = JSON.parse(decoder.decode(base64UrlDecode(encoded))) as SessionPayload;
    return payload.sub === "owner" && payload.exp > now;
  } catch {
    return false;
  }
};
