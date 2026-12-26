import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { getHub } from "../durable/user-hub";
import { ApiError, unauthorized } from "../lib/errors";
import {
  issueSessionToken,
  RENEW_AFTER_MS,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  verifySessionToken,
} from "../lib/session";
import type { AppEnv } from "./types";

const publicRoutes = new Set([
  "GET /api/auth/config",
  "POST /api/auth/login",
  "POST /api/channels/feishu/webhook",
  "POST /api/moments/capture",
  "GET /api/machine/ws",
  "POST /api/machine/pair",
  "POST /api/machine/progress",
  "GET /api/machine/bundle.mjs",
  "GET /api/machine/install.sh",
  "GET /api/machine/install-linux.sh",
  "GET /api/machine/release",
  "GET /api/machine/install.ps1",
]);

const sessionSecret = (c: Context<AppEnv>) => {
  if (!c.env.SESSION_SECRET) {
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 SESSION_SECRET");
  }
  return c.env.SESSION_SECRET;
};

export const setSession = async (c: Context<AppEnv>, ver: number) => {
  const token = await issueSessionToken(sessionSecret(c), ver);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
};

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { path, method } = c.req;
  if (publicRoutes.has(`${method} ${path}`)) return next();

  if (
    path.startsWith("/api/settings/capabilities/machine") ||
    path === "/api/settings/capabilities/test"
  ) {
    const origin = c.req.header("Origin");
    const site = c.req.header("Sec-Fetch-Site");
    const target = new URL(c.req.url);
    // Vite rewrites the Host header on loopback, not the browser's Fetch Metadata.
    const devProxy =
      site === "same-origin" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) &&
      /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin ?? "");
    if (
      site === "cross-site" ||
      site === "same-site" ||
      (origin && origin !== target.origin && !devProxy)
    ) {
      throw new ApiError(403, "FORBIDDEN", "请使用同源请求");
    }
  }

  const secret = sessionSecret(c);
  const cookie = getCookie(c, SESSION_COOKIE);
  const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const currentVer = await getHub(c.env).currentSessionVersion();

  for (const token of [cookie, bearer]) {
    const session = await verifySessionToken(token, secret);
    if (!session) continue;
    if (session.ver !== currentVer) continue;
    c.set("session", session);
    if (
      token === cookie &&
      Date.now() - session.iat >= RENEW_AFTER_MS &&
      path !== "/ws" &&
      path !== "/api/auth/logout"
    ) {
      await setSession(c, session.ver);
    }
    return next();
  }
  throw unauthorized();
};

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  if (!c.res.headers.has("cache-control")) {
    c.header("cache-control", "private, no-store");
  }
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  c.header("x-frame-options", "DENY");
};
