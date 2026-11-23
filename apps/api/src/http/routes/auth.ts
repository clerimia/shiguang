import { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { companionUpdateSchema, loginSchema } from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { constantTimeEqual } from "../../lib/crypto";
import { ApiError } from "../../lib/errors";
import { issueSessionToken, SESSION_COOKIE, SESSION_TTL_SECONDS } from "../../lib/session";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

export const authRoutes = new Hono<AppEnv>();

authRoutes.post("/api/auth/login", async (c) => {
  const { passcode } = await readJson(c, loginSchema);
  const expected = c.env.APP_PASSCODE;
  if (!expected) {
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 APP_PASSCODE");
  }
  if (!constantTimeEqual(passcode, expected)) {
    throw new ApiError(401, "INVALID_PASSCODE", "口令不正确");
  }
  const secret = c.env.SESSION_SECRET;
  if (!secret) {
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 SESSION_SECRET");
  }
  const token = await issueSessionToken(secret);
  const secure = new URL(c.req.url).protocol === "https:";
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure,
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
  const bootstrap = await getHub(c.env).bootstrap();
  return c.json({
    user: { id: "owner" },
    needs_onboarding: bootstrap.needs_onboarding,
  });
});

authRoutes.post("/api/auth/logout", (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

authRoutes.get("/api/bootstrap", async (c) => {
  const bootstrap = await getHub(c.env).bootstrap();
  return c.json(bootstrap);
});

authRoutes.get("/api/companion", async (c) => {
  const companion = await getHub(c.env).readCompanion();
  return c.json(companion);
});

authRoutes.put("/api/companion", async (c) => {
  const body = await readJson(c, companionUpdateSchema);
  const companion = await getHub(c.env).saveCompanion(body);
  return c.json(companion);
});
