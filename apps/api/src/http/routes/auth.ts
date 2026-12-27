import { Hono } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import {
  botUpdateSchema,
  loginSchema,
  onboardingCompleteSchema,
  ownerPreferencesUpdateSchema,
  type AuthConfig,
  type LoginResponse,
} from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { SESSION_COOKIE } from "../../lib/session";
import { authMode, verifyPasscode } from "../../services/auth";
import { setSession } from "../middleware";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

export const authRoutes = new Hono<AppEnv>();

authRoutes.get("/api/auth/config", (c) =>
  c.json({
    auth_mode: authMode(c.env),
    configured: Boolean(c.env.APP_PASSCODE && c.env.SESSION_SECRET),
    has_session_cookie: Boolean(getCookie(c, SESSION_COOKIE)),
  } satisfies AuthConfig),
);

authRoutes.post("/api/auth/login", async (c) => {
  const { passcode } = await readJson(c, loginSchema);
  verifyPasscode(c.env, passcode);
  const hub = getHub(c.env);
  const ver = await hub.currentSessionVersion();
  const { needs_onboarding } = await hub.bootstrap();
  await setSession(c, ver);
  return c.json({ ok: true, needs_onboarding } satisfies LoginResponse);
});

authRoutes.post("/api/auth/logout", async (c) => {
  await getHub(c.env).revokeAllSessions();
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

authRoutes.get("/api/bootstrap", async (c) => {
  return c.json(await getHub(c.env).bootstrap());
});

authRoutes.post("/api/onboarding/complete", async (c) => {
  const input = await readJson(c, onboardingCompleteSchema);
  const hub = getHub(c.env);
  try {
    return c.json(await hub.completeOnboarding(input));
  } catch (err) {
    const candidate = err as {
      code?: unknown;
      status?: unknown;
      message?: unknown;
      file?: unknown;
    };
    if (candidate?.code === "VERSION_CONFLICT") {
      const file = candidate.file ?? (await hub.memoryFile("PROFILE.md"));
      return c.json(
        {
          error: {
            code: "VERSION_CONFLICT",
            message:
              typeof candidate.message === "string"
                ? candidate.message
                : "PROFILE.md 已被其他操作更新",
          },
          ...(file ? { file } : {}),
        },
        409,
      );
    }
    throw err;
  }
});

authRoutes.get("/api/bot", async (c) => c.json(await getHub(c.env).readBot()));

authRoutes.put("/api/bot", async (c) => {
  const body = await readJson(c, botUpdateSchema);
  return c.json(await getHub(c.env).saveBot(body));
});

authRoutes.put("/api/owner", async (c) => {
  const body = await readJson(c, ownerPreferencesUpdateSchema);
  return c.json(await getHub(c.env).saveOwnerPreferences(body));
});
