import { Hono, type Context } from "hono";
import { deleteCookie } from "hono/cookie";
import {
  companionUpdateSchema,
  emailStartSchema,
  emailVerifySchema,
  loginSchema,
  type AuthConfig,
  type Bootstrap,
  type LoginResponse,
} from "@shiguang/shared";
import { getRegistry } from "../../durable/household-registry";
import { getHub } from "../../durable/user-hub";
import { forbidden, unauthorized } from "../../lib/errors";
import { SESSION_COOKIE } from "../../lib/session";
import { adminEmail, authMode, authProvider } from "../../services/auth";
import { setSession } from "../middleware";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

export const authRoutes = new Hono<AppEnv>();

authRoutes.get("/api/auth/config", (c) =>
  c.json({
    auth_mode: authMode(c.env),
    household_name: c.env.HOUSEHOLD_NAME ?? "拾光",
  } satisfies AuthConfig),
);

const candidateFor = async (c: Context<AppEnv>, email?: string) => {
  const candidate = await getRegistry(c.env).loginCandidate(adminEmail(c.env), email);
  if (!candidate) throw forbidden("该邮箱尚未加入家庭，请联系管理员");
  return candidate;
};

const login = async (c: Context<AppEnv>, { id, ver }: { id: string; ver: number }) => {
  if (!(await getRegistry(c.env).activate(id, ver))) throw unauthorized();
  const { needs_onboarding } = await getHub(c.env, id).bootstrap();
  await setSession(c, id, ver);
  return c.json({ user: { id }, needs_onboarding } satisfies LoginResponse);
};

authRoutes.post("/api/auth/login", async (c) => {
  const provider = authProvider(c.env);
  if (provider.mode !== "passcode") throw forbidden();
  const { passcode } = await readJson(c, loginSchema);
  provider.verifyPasscode(passcode);
  return login(c, await candidateFor(c));
});

authRoutes.post("/api/auth/email/start", async (c) => {
  if (authMode(c.env) !== "email_otp") throw forbidden();
  const { email } = await readJson(c, emailStartSchema);
  await candidateFor(c, email);
  const provider = authProvider(c.env);
  if (provider.mode !== "email_otp") throw forbidden();
  await provider.startOtp(email, c.req.header("CF-Connecting-IP"));
  return c.json({ ok: true });
});

authRoutes.post("/api/auth/email/verify", async (c) => {
  if (authMode(c.env) !== "email_otp") throw forbidden();
  const { email, code } = await readJson(c, emailVerifySchema);
  const candidate = await candidateFor(c, email);
  const provider = authProvider(c.env);
  if (provider.mode !== "email_otp") throw forbidden();
  await provider.verifyOtp(email, code, c.req.header("CF-Connecting-IP"));
  return login(c, candidate);
});

authRoutes.post("/api/auth/logout", async (c) => {
  await getRegistry(c.env).revoke(c.var.caller.id);
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

authRoutes.get("/api/bootstrap", async (c) => {
  const me = c.var.caller;
  const [bootstrap, members] = await Promise.all([
    getHub(c.env, c.var.targetHubId).bootstrap(),
    me.role === "admin" ? getRegistry(c.env).listMembers() : undefined,
  ]);
  return c.json({
    ...bootstrap,
    deployment_mode: members?.length === 1 ? "solo" : "household",
    me,
    ...(members ? { members } : {}),
  } satisfies Bootstrap);
});

authRoutes.get("/api/companion", async (c) =>
  c.json(await getHub(c.env, c.var.targetHubId).readCompanion()),
);

authRoutes.put("/api/companion", async (c) => {
  const body = await readJson(c, companionUpdateSchema);
  return c.json(await getHub(c.env, c.var.targetHubId).saveCompanion(body));
});
