import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { ApiError, unauthorized } from "../lib/errors";
import { SESSION_COOKIE, verifySessionToken } from "../lib/session";
import type { AppEnv } from "./types";

const bearerToken = (header: string | undefined): string | undefined => {
  if (!header) return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
};

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.path === "/api/auth/login") {
    await next();
    return;
  }
  const secret = c.env.SESSION_SECRET;
  if (!secret) {
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 SESSION_SECRET");
  }
  const candidates = [getCookie(c, SESSION_COOKIE), bearerToken(c.req.header("authorization"))];
  for (const token of candidates) {
    if (await verifySessionToken(token, secret)) {
      c.set("authenticated", true);
      await next();
      return;
    }
  }
  throw unauthorized();
};

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  c.header("x-frame-options", "DENY");
};
