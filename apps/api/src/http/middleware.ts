import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { memberIdSchema } from "@shiguang/shared";
import { getRegistry } from "../durable/household-registry";
import { ApiError, forbidden, unauthorized } from "../lib/errors";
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
  "POST /api/auth/email/start",
  "POST /api/auth/email/verify",
]);
const delegated =
  /^\/api\/(?:routines|routine-setup|briefings)(?:\/|$)|^\/api\/(?:companion|profile)$/;

const sessionSecret = (c: Context<AppEnv>) => {
  if (!c.env.SESSION_SECRET)
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 SESSION_SECRET");
  return c.env.SESSION_SECRET;
};

export const setSession = async (c: Context<AppEnv>, id: string, ver: number) => {
  const token = await issueSessionToken(sessionSecret(c), id, ver);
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
  const secret = sessionSecret(c);
  const params = c.req.queries("as_member") ?? [];
  const header = c.req.header("X-Care-Member");
  const careId = params[0] ?? header;
  if (
    params.length > 1 ||
    (header !== undefined && header !== careId) ||
    (careId !== undefined && !memberIdSchema.safeParse(careId).success)
  )
    throw forbidden();

  const cookie = getCookie(c, SESSION_COOKIE);
  const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  for (const token of [cookie, bearer]) {
    const session = await verifySessionToken(token, secret);
    if (!session) continue;
    const caller = await getRegistry(c.env).authorize(session.sub, session.ver, careId);
    if (caller === null) continue;
    if (!caller) throw forbidden();
    if (
      caller.role !== "admin" &&
      (path.startsWith("/api/inspector/") ||
        path.startsWith("/api/household/") ||
        (method === "PUT" && path === "/api/profile"))
    )
      throw forbidden();
    if (careId && method !== "GET" && !delegated.test(path)) {
      throw new ApiError(403, "CARE_READ_ONLY", "协管视角下仅可查看");
    }
    c.set("session", session);
    c.set("caller", caller);
    c.set("targetHubId", careId ?? caller.id);
    c.set("care", careId !== undefined);
    if (
      token === cookie &&
      Date.now() - session.iat >= RENEW_AFTER_MS &&
      path !== "/ws" &&
      path !== "/api/auth/logout"
    ) {
      await setSession(c, caller.id, session.ver);
    }
    return next();
  }
  throw unauthorized();
};

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  c.header("cache-control", "private, no-store");
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  c.header("x-frame-options", "DENY");
};
