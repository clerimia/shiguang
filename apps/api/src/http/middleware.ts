import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { routePath } from "hono/route";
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

export const shareManagementPath = "/api/artifacts/:id/share";

const publicRoutes = new Set([
  "GET /health",
  "GET /health/live",
  "GET /api/health",
  "GET /api/health/live",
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

  const shareManagement = routePath(c, -1) === shareManagementPath;
  const shareWrite = shareManagement && method !== "GET" && method !== "HEAD";
  const recoveryControl =
    path === "/api/settings/security/recovery" ||
    path.startsWith("/api/settings/security/recovery/");
  const recoveryWrite = recoveryControl && method !== "GET" && method !== "HEAD";
  if (
    shareManagement ||
    path.startsWith("/api/settings/capabilities/machine") ||
    path.startsWith("/api/settings/security") ||
    path === "/api/settings/capabilities/test"
  ) {
    const origin = c.req.header("Origin");
    const site = c.req.header("Sec-Fetch-Site");
    const target = new URL(c.req.url);
    // Vite rewrites the Host header on loopback, not the browser's Fetch Metadata.
    const devProxy =
      (!shareManagement || c.env.APP_ENV === "development") &&
      site === "same-origin" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) &&
      /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin ?? "");
    if (
      ((shareWrite || recoveryWrite) &&
        (!origin || (site !== undefined && site !== "same-origin"))) ||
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
  const hub = getHub(c.env);
  // 导入从第一次异步读取起绑定代际。鉴权成功后才返回冻结错误，避免泄露运行状态。
  let epochError: unknown;
  if (method === "POST" && path === "/api/memories/import") {
    try {
      c.set("operatingEpoch", await hub.captureOperatingEpoch());
    } catch (error) {
      epochError = error;
    }
  }
  const currentVer = await hub.currentSessionVersion();

  // A bearer must never rescue a missing, expired or revoked owner cookie.
  for (const token of shareManagement || recoveryControl ? [cookie] : [cookie, bearer]) {
    const session = await verifySessionToken(token, secret);
    if (!session) continue;
    if (session.ver !== currentVer) continue;
    if (epochError !== undefined) throw epochError;
    const renew =
      token === cookie &&
      Date.now() - session.iat >= RENEW_AFTER_MS &&
      path !== "/ws" &&
      path !== "/api/auth/logout";
    c.set("session", session);
    c.set("sessionAuth", token === cookie ? "cookie" : "bearer");
    c.set("renewSession", renew ? "yes" : "no");
    if (c.var.renewSession === "yes") await setSession(c, session.ver);
    return next();
  }
  throw unauthorized();
};

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  if (routePath(c, -1) === shareManagementPath) {
    c.header("x-robots-tag", "noindex, nofollow");
  }
  if (!c.res.headers.has("cache-control")) {
    c.header("cache-control", "private, no-store");
  }
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  c.header("x-frame-options", "DENY");
};
