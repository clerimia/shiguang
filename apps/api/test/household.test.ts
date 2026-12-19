import {
  bootstrapSchema,
  memoryImportResponseSchema,
  notificationCategory,
  type ChatHistoryResponse,
  type Member,
} from "@shiguang/shared";
import {
  env,
  evictDurableObject,
  listDurableObjectIds,
  reset,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getHub } from "../src/durable/user-hub";
import { getRegistry } from "../src/durable/household-registry";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { base64UrlEncode } from "../src/lib/crypto";
import { issueSessionToken, SESSION_COOKIE, verifySessionToken } from "../src/lib/session";
import { Auth0OtpProvider } from "../src/services/auth";

const bindings = env as unknown as Env;
const adminEmail = "admin@example.test";
const familyEmail = "family@example.test";
const issuer = "https://tenant.example.test/";
const code = "012345";
const encode = (value: unknown) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));

// Only the Auth0 boundary is mocked. The gateway still verifies real RS256 signatures.
async function mockAuth0(overrides: Record<string, unknown> = {}, invalidSignature = false) {
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const keys = (await crypto.subtle.generateKey(
    { ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicKey = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const calls: { path: string; headers: Headers; body: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", function (this: unknown, url: string, init?: RequestInit) {
    if (this !== globalThis) {
      throw new TypeError("Illegal invocation");
    }
    new Request(url, init);
    return (async () => {
      const path = new URL(url).pathname;
      if (!url.startsWith(issuer)) throw new Error("Unexpected origin");
      const body = JSON.parse(String(init?.body ?? "{}"));
      delete body.client_secret;
      calls.push({ path, headers: new Headers(init?.headers), body });
      if (path === "/passwordless/start") return Response.json({});
      if (path === "/.well-known/jwks.json")
        return Response.json({ keys: [{ ...publicKey, kid: "local" }] });
      if (path !== "/oauth/token" || body.otp !== code) return new Response(null, { status: 400 });
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: issuer,
        aud: "client",
        iat: now,
        exp: now + 600,
        email: body.username,
        email_verified: true,
        ...overrides,
      };
      const content = `${encode({ alg: "RS256", kid: "local" })}.${encode(claims)}`;
      const sig = new Uint8Array(
        await crypto.subtle.sign(algorithm, keys.privateKey, new TextEncoder().encode(content)),
      );
      if (invalidSignature) sig[0] = sig[0]! ^ 1;
      return Response.json({ id_token: `${content}.${base64UrlEncode(sig)}` });
    })();
  });
  return calls;
}

function request(
  path: string,
  cookie = "",
  method = "GET",
  data?: unknown,
  headers: Record<string, string> = {},
  mode: Env["AUTH_MODE"] = "auth0",
) {
  const form = data instanceof FormData;
  return app.request(
    `https://shiguang.test${path}`,
    {
      method,
      headers: {
        cookie,
        ...(!form && data ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: form ? data : JSON.stringify(data),
    },
    {
      ...bindings,
      AUTH_MODE: mode,
      ADMIN_EMAIL: adminEmail,
      AUTH0_DOMAIN: new URL(issuer).hostname,
      AUTH0_CLIENT_ID: "client",
      AUTH0_CLIENT_SECRET: crypto.randomUUID(),
    },
  );
}
const verify = (email: string) => request("/api/auth/email/verify", "", "POST", { email, code });
function cookieOf(response: Response) {
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  expect(cookie).toBeTruthy();
  return cookie!;
}
async function bootstrap(cookie: string) {
  const response = await request("/api/bootstrap", cookie);
  expect(response.status).toBe(200);
  return bootstrapSchema.parse(await response.json());
}
async function invite(admin: string, email = familyEmail) {
  const response = await request("/api/household/invite", admin, "POST", { email });
  expect(response.status).toBe(201);
  return response.json<{ member: Member; invite_url: string }>();
}
async function household() {
  await mockAuth0();
  const admin = cookieOf(await verify(adminEmail));
  const { member } = await invite(admin);
  const user = cookieOf(await verify(familyEmail));
  return { admin, user, id: member.id, care: { "X-Care-Member": member.id } };
}

// Miniflare can retain IDs from earlier cases even after reset clears their storage.
const hubIds = async () => (await listDurableObjectIds(bindings.USER_HUB)).map(String).sort();
let initialHubs: string[];
beforeEach(async () => {
  await reset();
  initialHubs = await hubIds();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("rejects unknown emails before contacting Auth0 or allocating a UserHub", async () => {
  const external = vi.fn();
  vi.stubGlobal("fetch", external);
  expect(await (await request("/api/auth/config")).json()).toMatchObject({
    auth_mode: "email_otp",
    household_name: "拾光",
  });
  for (const action of ["start", "verify"]) {
    const response = await request(`/api/auth/email/${action}`, "", "POST", {
      email: familyEmail,
      code,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { message: "该邮箱尚未加入家庭，请联系管理员" },
    });
  }
  expect(external).not.toHaveBeenCalled();
  expect(await hubIds()).toEqual(initialHubs);
});

it("starts in solo mode and activates an invite using the Auth0 passwordless grant", async () => {
  const calls = await mockAuth0();
  const admin = cookieOf(await verify(adminEmail));
  expect(await bootstrap(admin)).toMatchObject({
    deployment_mode: "solo",
    me: { role: "admin", ui_density: "standard" },
  });
  const { member, invite_url } = await invite(admin);
  expect(invite_url).toBe(`/login?email=${encodeURIComponent(familyEmail)}`);
  expect(member).toMatchObject({
    role: "member",
    status: "invited",
    ui_density: "simple",
    font_scale: "large",
    care_visible: true,
    allow_external_tools: false,
  });
  expect(member).not.toHaveProperty("session_version");
  expect(await bootstrap(admin)).toMatchObject({
    deployment_mode: "household",
    members: [{ role: "admin" }, member],
  });
  expect(
    (await request("/api/household/invite", admin, "POST", { email: familyEmail.toUpperCase() }))
      .status,
  ).toBe(409);
  expect((await request(`/api/bootstrap?as_member=${member.id}`, admin)).status).toBe(403);
  calls.length = 0;
  const start = await request(
    "/api/auth/email/start",
    "",
    "POST",
    { email: familyEmail.toUpperCase() },
    { "CF-Connecting-IP": "192.0.2.1" },
  );
  expect(start.status).toBe(200);
  expect(calls[0]?.headers.get("auth0-forwarded-for")).toBe("192.0.2.1");
  expect(calls[0]?.headers.get("x-request-language")).toBe("zh-CN");
  expect(calls[0]?.body).toMatchObject({ connection: "email", send: "code", email: familyEmail });
  const login = await verify(familyEmail);
  const cookie = cookieOf(login);
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=7776000"])
    expect(login.headers.get("set-cookie")?.includes(attribute)).toBe(true);
  expect(calls.map((c) => c.path)).toEqual([
    "/passwordless/start",
    "/oauth/token",
    "/.well-known/jwks.json",
  ]);
  expect(calls[1]?.body).toMatchObject({
    grant_type: "http://auth0.com/oauth/grant-type/passwordless/otp",
    realm: "email",
    username: familyEmail,
    otp: code,
  });
  const state = await bootstrap(cookie);
  expect(state.me).toMatchObject({ id: member.id, status: "active" });
  expect(state).not.toHaveProperty("members");
  expect((await request("/api/bootstrap", cookie)).headers.has("set-cookie")).toBe(false);
  const secret = bindings.SESSION_SECRET!;
  const session = await verifySessionToken(cookie.split("=")[1], secret);
  expect(session?.sub).toBe(member.id);
  expect(session!.exp - session!.iat).toBe(90 * 86400000);
  const aged = await issueSessionToken(secret, member.id, session!.ver, Date.now() - 2 * 86400000);
  const renewed = cookieOf(await request("/api/bootstrap", `${SESSION_COOKIE}=${aged}`));
  const fresh = await verifySessionToken(renewed.split("=")[1], secret);
  expect(fresh!.iat).toBeGreaterThanOrEqual(session!.iat);
  expect((await request(`/api/household/members/${member.id}/revoke`, admin, "POST")).status).toBe(
    200,
  );
  for (const old of [cookie, renewed])
    expect((await request("/api/bootstrap", old)).status).toBe(401);
});

it("validates OTP syntax, claims, and signature before activating a login", async () => {
  const claims: Record<string, unknown> = {};
  const calls = await mockAuth0(claims);
  expect(
    (await request("/api/auth/email/verify", "", "POST", { email: adminEmail, code: "dddddd" }))
      .status,
  ).toBe(400);
  expect(calls).toHaveLength(0);
  for (const invalid of [
    { iss: "other" },
    { aud: "other" },
    { aud: ["client", "other"] },
    { exp: 1 },
    { iat: 1 },
    { email_verified: false },
    { email: familyEmail },
  ]) {
    Object.assign(claims, invalid);
    const response = await verify(adminEmail);
    expect(response.status).toBe(401);
    expect(response.headers.has("set-cookie")).toBe(false);
    for (const key of Object.keys(invalid)) delete claims[key];
  }
  await mockAuth0({}, true);
  expect((await verify(adminEmail)).status).toBe(401);
  expect(await hubIds()).toEqual(initialHubs);
});

it.each(["passcode", "mock"] as const)(
  "%s keeps local login and invalidates all sessions at logout",
  async (mode) => {
    const login = (passcode: string) =>
      request("/api/auth/login", "", "POST", { passcode }, {}, mode);
    expect((await login("incorrect")).status).toBe(401);
    const first = cookieOf(await login(bindings.APP_PASSCODE!));
    const second = cookieOf(await login(bindings.APP_PASSCODE!));
    expect((await request("/api/auth/logout", first, "POST", undefined, {}, mode)).status).toBe(
      200,
    );
    expect((await request("/api/bootstrap", second, "GET", undefined, {}, mode)).status).toBe(401);
  },
);

it("disabling and restoring a member never restores prior sessions", async () => {
  const { admin, user, id } = await household();
  const update = (data: unknown) => request(`/api/household/members/${id}`, admin, "PATCH", data);
  expect(
    await (
      await update({ display_name: "家人", daily_token_limit: 500, status: "disabled" })
    ).json(),
  ).toMatchObject({ display_name: "家人", daily_token_limit: 500, status: "disabled" });
  expect((await verify(familyEmail)).status).toBe(403);
  expect((await request(`/api/bootstrap?as_member=${id}`, admin)).status).toBe(403);
  expect((await update({ status: "active" })).status).toBe(200);
  expect((await request("/api/bootstrap", user)).status).toBe(401);
  expect((await bootstrap(cookieOf(await verify(familyEmail)))).me.id).toBe(id);
});

it("maps provider throttling and outages without returning provider responses", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const [status, expected] of [
    [429, 429],
    [503, 502],
  ] as const) {
    vi.stubGlobal("fetch", function (this: unknown, url: string, init?: RequestInit) {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      new Request(url, init);
      return Promise.resolve(new Response("provider detail", { status }));
    });
    const result = await request("/api/auth/email/start", "", "POST", { email: adminEmail });
    expect(result.status).toBe(expected);
    expect(await result.text()).not.toContain("provider detail");
  }
  expect(errorSpy).toHaveBeenCalledWith("[shiguang] auth0 request failed", {
    path: "passwordless/start",
    status: 503,
  });
});

it("invokes global fetch with globalThis receiver and wraps synchronous fetch throws as 502", async () => {
  const receivers: unknown[] = [];
  vi.stubGlobal("fetch", function (this: unknown, url: string, init?: RequestInit) {
    receivers.push(this);
    if (this !== globalThis) {
      throw new TypeError("Illegal invocation");
    }
    new Request(url, init);
    return Promise.resolve(Response.json({}));
  });

  const ok = await request("/api/auth/email/start", "", "POST", { email: adminEmail });
  expect(ok.status).toBe(200);
  expect(receivers).toEqual([globalThis]);

  const customReceivers: unknown[] = [];
  const customProvider = new Auth0OtpProvider(
    {
      AUTH0_DOMAIN: new URL(issuer).hostname,
      AUTH0_CLIENT_ID: "client",
      AUTH0_CLIENT_SECRET: "secret",
    },
    function (this: unknown, url: string | URL | Request, init?: RequestInit) {
      customReceivers.push(this);
      if (this !== globalThis && this !== undefined) {
        throw new TypeError("Illegal invocation");
      }
      new Request(url as RequestInfo, init);
      return Promise.resolve(Response.json({}));
    } as typeof fetch,
  );
  await expect(customProvider.startOtp(adminEmail)).resolves.toBeUndefined();
  expect(customReceivers).toEqual([undefined]);

  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", function () {
    throw new TypeError("Illegal invocation");
  });
  const failed = await request("/api/auth/email/start", "", "POST", { email: adminEmail });
  expect(failed.status).toBe(502);
  const payload = await failed.json<{ error: { code: string; message: string } }>();
  expect(payload).toEqual({
    error: { code: "AUTH_UNAVAILABLE", message: "邮箱验证服务暂不可用" },
  });
  expect(errorSpy).toHaveBeenCalledWith("[shiguang] auth0 request failed", {
    path: "passwordless/start",
    name: "TypeError",
    message: "Illegal invocation",
  });
  expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(adminEmail);
});

it("rejects 3xx redirects under redirect:'manual' as 502 and logs sanitized diagnostics", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const redirectModes: Array<string | undefined> = [];
  vi.stubGlobal("fetch", function (this: unknown, url: string, init?: RequestInit) {
    if (this !== globalThis) {
      throw new TypeError("Illegal invocation");
    }
    new Request(url, init);
    redirectModes.push(init?.redirect);
    return Promise.resolve(
      new Response("redirect body", {
        status: 302,
        headers: { location: "https://evil.example.test/steal" },
      }),
    );
  });

  const startRes = await request("/api/auth/email/start", "", "POST", { email: adminEmail });
  expect(startRes.status).toBe(502);
  expect(await startRes.json()).toEqual({
    error: { code: "AUTH_UNAVAILABLE", message: "邮箱验证服务暂不可用" },
  });
  expect(redirectModes).toEqual(["manual"]);
  expect(errorSpy).toHaveBeenCalledWith("[shiguang] auth0 request failed", {
    path: "passwordless/start",
    status: 302,
  });
  const startLog = JSON.stringify(errorSpy.mock.calls);
  expect(startLog).not.toContain(adminEmail);
  expect(startLog).not.toContain("evil.example.test");
  expect(startLog).not.toContain("redirect body");

  errorSpy.mockClear();
  const verifyRes = await verify(adminEmail);
  expect(verifyRes.status).toBe(502);
  expect(await verifyRes.json()).toEqual({
    error: { code: "AUTH_UNAVAILABLE", message: "邮箱验证服务暂不可用" },
  });
  expect(errorSpy).toHaveBeenCalledWith("[shiguang] auth0 request failed", {
    path: "oauth/token",
    status: 302,
  });
  const verifyLog = JSON.stringify(errorSpy.mock.calls);
  expect(verifyLog).not.toContain(code);
  expect(verifyLog).not.toContain(adminEmail);
});

const atoms = "/api/corridor/atoms";
const memory = "/api/memories/file?path=MEMORY.md";
const chat = "/api/chat/history";
const tasks = "/api/tasks";

it("keeps manual model probes admin-only and denies care writes", async () => {
  const { admin, user, care, id } = await household();
  const path = "/api/inspector/model/probe";
  expect((await request(path, user, "POST")).status).toBe(403);
  expect((await request(path, admin, "POST", undefined, care)).status).toBe(403);
  expect((await request(`${path}?as_member=${id}`, admin, "POST")).status).toBe(403);
  expect(await (await request(path, admin, "POST")).json()).toEqual({ status: "healthy" });
  expect((await request("/api/model/probe", user, "POST")).status).toBe(200);
  expect((await request("/api/model/probe", admin, "POST", undefined, care)).status).toBe(403);
});

it("applies invited and updated budgets independently to each member, including background runs", async () => {
  const { admin, user, id } = await household();
  const email = "limited@example.test";
  const invitation = await request("/api/household/invite", admin, "POST", {
    email,
    daily_token_limit: 0,
  });
  const limitedId = (await invitation.json<{ member: Member }>()).member.id;
  const limited = cookieOf(await verify(email));
  expect(await getRegistry(bindings).dailyTokenLimit(limitedId)).toBe(0);
  expect(
    await runInDurableObject(getHub(bindings, limitedId), async (instance) => {
      await instance.bootstrap();
      return instance["db"].get<{ value: string }>(
        "SELECT value FROM settings WHERE key='daily_token_limit'",
      );
    }),
  ).toEqual({ value: "0" });
  const send = async (cookie: string, memberId: string) => {
    const response = await request("/api/chat/send", cookie, "POST", {
      text: "测试用量",
      client_event_id: crypto.randomUUID(),
    });
    expect(response.status).toBe(202);
    return runInDurableObject(getHub(bindings, memberId), async (instance) => {
      await instance["waitUntilQuiescent"]();
      return instance["db"].get<{ total: number }>(
        "SELECT COALESCE(SUM(tokens_used),0) AS total FROM run_traces",
      );
    });
  };
  const setLimit = async (memberId: string, limit: number | null) => {
    expect(
      (
        await request(`/api/household/members/${memberId}`, admin, "PATCH", {
          daily_token_limit: limit,
        })
      ).status,
    ).toBe(200);
  };
  expect(await send(limited, limitedId)).toEqual({ total: 0 });
  expect(await readText(chat, limited)).toContain("今天的用量已到上限");
  const first = (await send(user, id))!.total;
  expect(first).toBeGreaterThan(0);
  await setLimit(id, first);
  expect(await send(user, id)).toEqual({ total: first });
  const hub = getHub(bindings, id);
  const routine = await hub.createRoutineItem({
    title: "检查用量",
    prompt: "例程",
    cron_expr: "* * * * *",
  });
  await runInDurableObject(hub, async (instance) => {
    await instance["db"].run(
      "UPDATE routines SET next_run_at=? WHERE id=?",
      Date.now() - 1,
      routine.id,
    );
    await instance.alarm();
    await instance["waitUntilQuiescent"]();
    expect(
      await instance["db"].get(
        "SELECT tokens_used,outcome FROM run_traces WHERE trigger_source=?",
        routine.id,
      ),
    ).toEqual({ tokens_used: 0, outcome: "failed" });
  });
  await setLimit(limitedId, null);
  expect((await send(limited, limitedId))!.total).toBeGreaterThan(0);
  expect(await send(user, id)).toEqual({ total: first });
  await setLimit(id, first + 1);
  expect((await send(user, id))!.total).toBeGreaterThan(first);
});
async function readText(path: string, cookie: string, headers: Record<string, string> = {}) {
  const response = await request(path, cookie, "GET", undefined, headers);
  expect(response.status, path).toBe(200);
  return response.text();
}

it("isolates two members and lets an observer read without marking a task seen", async () => {
  const { admin, user, id, care } = await household();
  const email = "second@example.test";
  const second = await invite(admin, email);
  const other = cookieOf(await verify(email));
  expect(getHub(bindings, id).id.equals(getHub(bindings, second.member.id).id)).toBe(false);
  for (const [cookie, marker] of [
    [user, "first-entry"],
    [other, "second-entry"],
  ] as const) {
    expect((await request(atoms, cookie, "POST", { content: marker })).status).toBe(201);
    const file = await (await request(memory, cookie)).json<{ version: number }>();
    expect(
      (
        await request("/api/memories/file", cookie, "PUT", {
          path: "MEMORY.md",
          content_md: marker,
          expected_version: file.version,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("/api/chat/send", cookie, "POST", {
          text: marker,
          client_event_id: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    expect((await request(tasks, cookie, "POST", { title: marker, prompt: marker })).status).toBe(
      201,
    );
  }
  for (const path of [atoms, memory, chat, tasks]) {
    const first = await readText(path, user);
    expect(first, path).toContain("first-entry");
    expect(first, path).not.toContain("second-entry");
    const next = await readText(path, other);
    expect(next, path).toContain("second-entry");
    expect(next, path).not.toContain("first-entry");
    expect(await readText(path, admin, care)).toContain("first-entry");
    expect(
      await readText(`${path}${path.includes("?") ? "&" : "?"}as_member=${id}`, admin),
    ).toContain("first-entry");
  }
  const firstTask = async () =>
    (
      await (
        await request(tasks, user)
      ).json<{ tasks: { id: string; has_unseen_result: boolean }[] }>()
    ).tasks[0]!;
  await vi.waitFor(async () => expect((await firstTask()).has_unseen_result).toBe(true), {
    timeout: 4000,
  });
  const path = `${tasks}/${(await firstTask()).id}`;
  expect((await request(path, other)).status).toBe(404);
  expect(await readText(path, admin, care)).toContain("first-entry");
  expect((await firstTask()).has_unseen_result).toBe(true);
  await readText(path, user);
  expect((await firstTask()).has_unseen_result).toBe(false);
  expect((await request(`/api/bootstrap?as_member=${id}`, other)).status).toBe(403);
}, 15000);

it("organizes a Markdown attachment through memory tools and posts a versioned receipt", async () => {
  const { user, id } = await household();
  const body = new FormData();
  body.set("file", new File(["# 阅读\n我喜欢历史书。"], "读书.md"));
  const response = await request("/api/memories/import", user, "POST", body);
  expect(response.status).toBe(201);
  const result = memoryImportResponseSchema.parse(await response.json());
  expect(result.folder).toBe("偏好");
  expect(result.task_id).toBeTruthy();
  const history = async () => (await request(chat, user)).json<ChatHistoryResponse>();
  await vi.waitFor(
    async () => {
      const receipt = (await history()).messages.find(
        (message) => message.target_channel === "task:" + result.task_id,
      );
      expect(receipt?.lineage.trigger_source).toBe("memory_import");
      const updated = receipt?.parts.find((part) => part.type === "memory_update");
      expect(updated?.paths).toEqual(["偏好/读书-整理.md"]);
    },
    { timeout: 6000 },
  );
  const file = await getHub(bindings, id).memoryFile("偏好/读书-整理.md");
  expect(file?.content_md).toContain("我喜欢历史书。");
  expect(file?.revisions[0]?.source_run_id).toBe(result.task_id);
  const card = (await history()).messages
    .flatMap((m) => m.parts)
    .find((p) => p.type === "task_status" && p.task_id === result.task_id);
  expect(card).toMatchObject({ attachment: { name: "读书.md", path: result.file.path } });
}, 15000);

it("isolates imported originals, denies care writes and resolves duplicate names", async () => {
  const { admin, user, id, care } = await household();
  const form = new FormData();
  form.set("file", new File(["我喜欢茶"], "笔记.txt"));
  form.set("folder", "生活");
  form.set("organize", "false");
  const path = "/api/memories/import";
  expect((await request(path, admin, "POST", form, care)).status).toBe(403);
  const imports = await Promise.all(
    [1, 2].map(async () => {
      const response = await request(path, user, "POST", form);
      expect(response.status).toBe(201);
      return memoryImportResponseSchema.parse(await response.json());
    }),
  );
  expect(new Set(imports.map((item) => item.file.path))).toEqual(
    new Set(["生活/笔记.md", "生活/笔记-2.md"]),
  );
  for (const result of imports) {
    expect(result.task_id).toBeUndefined();
    expect(result.extracted_chars).toBe(4);
    expect(result.r2_key.startsWith(`media/${id}/imports/`)).toBe(true);
    const url = "/api/media/" + result.r2_key;
    expect(await (await request(url, user)).text()).toBe("我喜欢茶");
    expect((await request(url, admin)).status).toBe(403);
    expect((await request(url, admin, "GET", undefined, care)).status).toBe(200);
  }
  form.set("folder", "instructions");
  expect((await request(path, user, "POST", form)).status).toBe(400);
});

it("enforces member prefixes for R2 downloads, records and replies", async () => {
  const { admin, user, id, care } = await household();
  const email = "second@example.test";
  await invite(admin, email);
  const other = cookieOf(await verify(email));
  const form = new FormData();
  form.set("file", new File(["test-image"], "image.png", { type: "image/png" }));
  const upload = await request("/api/media/upload", user, "POST", form);
  expect(upload.status).toBe(201);
  const { r2_key, url } = await upload.json<{ r2_key: string; url: string }>();
  expect(r2_key.startsWith(`media/${id}/`)).toBe(true);
  for (const [cookie, headers] of [
    [user, {}],
    [admin, care],
  ] as const) {
    const response = await request(url, cookie, "GET", undefined, headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new TextEncoder().encode("test-image"),
    );
  }
  expect((await request(url, other)).status).toBe(403);
  expect((await request(url, admin)).status).toBe(403);
  expect((await request(url.replace(`${id}/`, ""), user)).status).toBe(400);
  const image = { image_r2_key: r2_key };
  expect((await request(atoms, user, "POST", image)).status).toBe(201);
  const root = await (
    await request(atoms, other, "POST", { content: "thread" })
  ).json<{ id: string }>();
  for (const path of [atoms, `${atoms}/${root.id}/replies`])
    expect((await request(path, other, "POST", image)).status).toBe(403);
});

it("restricts care writes to delegated settings and routines and honors opt-out immediately", async () => {
  const { admin, user, id, care } = await household();
  const adminId = (await bootstrap(admin)).me.id;
  expect((await request(`/api/bootstrap?as_member=${adminId}`, admin)).status).toBe(403);
  expect(
    (await request(`/api/bootstrap?as_member=${adminId}`, admin, "GET", undefined, care)).status,
  ).toBe(403);
  expect(
    (await request(`/api/household/members/${adminId}`, admin, "PATCH", { status: "disabled" }))
      .status,
  ).toBe(403);
  for (const [method, path] of [
    ["GET", "/api/inspector/overview"],
    ["GET", "/api/household/members"],
    ["PUT", "/api/profile"],
    ["POST", "/api/household/invite"],
  ] as const) {
    expect((await request(path, user, method)).status, path).toBe(403);
  }
  for (const [method, path] of [
    ["POST", "/api/chat/send"],
    ["POST", atoms],
    ["DELETE", `${atoms}/item`],
    ["PUT", memory],
    ["POST", "/api/memories/folders"],
    ["DELETE", "/api/memories/folders/test"],
    ["POST", "/api/onboarding/complete"],
    ["POST", "/api/approvals/item/resolve"],
    ["PUT", "/api/push/preferences"],
    ["POST", "/api/push/subscribe"],
    ["DELETE", "/api/push/subscribe"],
    ["POST", "/api/media/upload"],
    ["PATCH", "/api/me/preferences"],
    ["POST", tasks],
  ] as const) {
    const response = await request(path, admin, method, {}, care);
    expect(response.status, path).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "CARE_READ_ONLY" } });
  }
  expect(
    (
      await request(
        "/api/routines",
        admin,
        "POST",
        { title: "family-routine", prompt: "回顾今天", cron_expr: "0 22 * * *" },
        care,
      )
    ).status,
  ).toBe(201);
  const setup = await request(
    "/api/routine-setup",
    admin,
    "POST",
    { request: "每天晚上回顾今天" },
    care,
  );
  expect(setup.status).toBe(201);
  const { session } = await setup.json<{ session: { id: string } }>();
  expect((await request(`/api/routine-setup/${session.id}`, user)).status).toBe(200);
  expect((await request(`/api/routine-setup/${session.id}`, admin)).status).toBe(404);
  expect(
    (await request("/api/companion", admin, "PUT", { name: "family-companion" }, care)).status,
  ).toBe(200);
  expect((await request("/api/profile", admin, "PUT", {}, care)).status).toBe(200);
  expect(
    (
      await request(
        "/api/briefings/preference",
        admin,
        "PUT",
        { preference: "family-briefing" },
        care,
      )
    ).status,
  ).toBe(200);
  for (const path of ["/api/routines", "/api/companion", "/api/briefings"]) {
    expect(await readText(path, user)).toContain("family-");
    expect(await readText(path, admin)).not.toContain("family-");
  }
  expect((await request("/api/me/preferences", user, "PATCH", { role: "admin" })).status).toBe(400);
  expect(
    await (
      await request("/api/me/preferences", user, "PATCH", {
        care_visible: false,
        font_scale: "normal",
      })
    ).json(),
  ).toMatchObject({ care_visible: false, font_scale: "normal" });
  expect((await request(`${chat}?as_member=${id}`, admin)).status).toBe(403);
  expect((await request(atoms, admin, "GET", undefined, care)).status).toBe(403);
});

const upgrade = (cookie: string, target?: string) =>
  request(target ? `/ws?as_member=${target}` : "/ws", cookie, "GET", undefined, {
    Upgrade: "websocket",
  });
async function connect(cookie: string, target?: string) {
  const response = await upgrade(cookie, target);
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  const messages: string[] = [];
  ws.addEventListener("message", (event) => {
    messages.push(String(event.data));
  });
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => resolve(event.code)),
  );
  ws.accept();
  await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0));
  return { ws, messages, closed };
}

it("schedules offline push with an observer but skips it when the owner is connected", async () => {
  const { admin, user, id } = await household();
  const hub = getHub(bindings, id);
  const observer = await connect(admin, id);
  const post = () =>
    runInDurableObject(hub, async (instance) => {
      const push = vi
        .spyOn(instance as unknown as { pushOffline: () => Promise<void> }, "pushOffline")
        .mockResolvedValue();
      try {
        await instance["postMessage"]({
          channel: "chat",
          parts: [{ type: "text", text: "timer" }],
          notified: true,
          isFinal: true,
          lineage: {
            turn_id: "turn",
            trigger_type: "follow_up_timer",
            trigger_source: "timer",
            origin_message_id: null,
            is_final: true,
          },
        });
        return push.mock.calls.length;
      } finally {
        push.mockRestore();
      }
    });
  expect(await post()).toBe(1);
  const owner = await connect(user);
  expect(await post()).toBe(0);
  owner.ws.close();
  observer.ws.close();
});

it("keeps observers out of delivery receipts and rechecks consent and revocation on live sockets", async () => {
  const { admin, user, id } = await household();
  const stub = getHub(bindings, id);
  expect((await upgrade(user, (await bootstrap(admin)).me.id)).status).toBe(403);
  const observer = await connect(admin, id);
  const send = async (text: string) => {
    expect(
      (
        await request("/api/chat/send", user, "POST", {
          text,
          client_event_id: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
  };
  const dispatch = () =>
    runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec("SELECT dispatch_status FROM outbox ORDER BY rowid DESC LIMIT 1")
          .toArray()[0]?.dispatch_status,
    );
  await send("first");
  await vi.waitFor(() => expect(observer.messages.join()).toContain("outbox.message"));
  expect(await dispatch()).toBe("pending");
  await evictDurableObject(stub);
  expect(
    (await request("/api/me/preferences", user, "PATCH", { care_visible: false })).status,
  ).toBe(200);
  expect((await upgrade(admin, id)).status).toBe(403);
  const self = await connect(user);
  const before = observer.messages.length;
  await send("second");
  await vi.waitFor(() => expect(self.messages.join()).toContain("outbox.message"));
  expect(await observer.closed).toBe(4003);
  expect(observer.messages).toHaveLength(before);
  await vi.waitFor(async () => expect(await dispatch()).toBe("sent"));
  expect((await request(`/api/household/members/${id}/revoke`, admin, "POST")).status).toBe(200);
  self.ws.send(JSON.stringify({ type: "ping" }));
  expect(await self.closed).toBe(4003);
}, 15000);

it("skips onboarding for simple members without pre-allocating UserHub DOs and includes care_admin_name", async () => {
  await mockAuth0();
  const admin = cookieOf(await verify(adminEmail));
  const adminState = await bootstrap(admin);
  expect(adminState.care_admin_name).toBeUndefined();
  const afterAdminHubs = await hubIds();

  // Inviting a simple member must not allocate a UserHub DO until first login.
  const simpleInvite = await invite(admin, familyEmail);
  expect(simpleInvite.member.ui_density).toBe("simple");
  expect(await hubIds()).toEqual(afterAdminHubs);

  const simpleLogin = await verify(familyEmail);
  const simpleCookie = cookieOf(simpleLogin);
  expect(await simpleLogin.json()).toMatchObject({ needs_onboarding: false });
  const simpleState = await bootstrap(simpleCookie);
  expect(simpleState.needs_onboarding).toBe(false);
  expect(simpleState.companion.name).toBe("拾光");
  expect(simpleState.care_admin_name).toBe("管理员");

  expect(
    (
      await request(`/api/household/members/${adminState.me.id}`, admin, "PATCH", {
        display_name: "小明",
      })
    ).status,
  ).toBe(200);
  expect((await bootstrap(simpleCookie)).care_admin_name).toBe("小明");
  expect((await bootstrap(admin)).care_admin_name).toBeUndefined();

  // Standard-density members still go through onboarding on first activation.
  const standardEmail = "standard@example.test";
  const standardInvite = await request("/api/household/invite", admin, "POST", {
    email: standardEmail,
    ui_density: "standard",
  });
  expect(standardInvite.status).toBe(201);
  const standardLogin = await verify(standardEmail);
  const standardCookie = cookieOf(standardLogin);
  expect(await standardLogin.json()).toMatchObject({ needs_onboarding: true });
  expect((await bootstrap(standardCookie)).needs_onboarding).toBe(true);
});

it("commits preferences, profile and one welcome even across retries", async () => {
  await mockAuth0();
  const cookie = cookieOf(await verify(adminEmail));
  const hub = getHub(bindings, (await bootstrap(cookie)).me.id);
  const complete = (input: object) => request("/api/onboarding/complete", cookie, "POST", input);
  const input = {
    user_display_name: "小夏",
    companion_name: "星星",
    focus_areas: ["毕业设计"],
    briefing_time: "08:45",
    quiet_mode: false,
  };
  expect((await complete({ ...input, briefing_time: "28:88" })).status).toBe(400);
  expect((await hub.bootstrap()).needs_onboarding).toBe(true);
  const responses = await Promise.all([complete(input), complete(input)]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  expect(await bootstrap(cookie)).toMatchObject({
    me: { display_name: "小夏" },
    needs_onboarding: false,
    companion: {
      name: "星星",
      focus_areas: ["毕业设计"],
      briefing_time: "08:45",
      quiet_mode: false,
    },
  });
  expect(await (await request("/api/auth/config", cookie)).json()).toMatchObject({
    has_session_cookie: true,
  });
  const profile = await hub.memoryFile("PROFILE.md");
  expect(profile?.content_md).toContain("小夏最近在关注毕业设计");
  const displayName = () =>
    runInDurableObject(
      hub,
      async (_, state) =>
        state.storage.sql.exec("SELECT value FROM settings WHERE key='user_display_name'").one()
          .value,
    );
  expect(await displayName()).toBe("小夏");
  await request("/api/me/preferences", cookie, "PATCH", { display_name: "阿夏" });
  expect(await displayName()).toBe("阿夏");
  await hub.saveMemory({
    path: "PROFILE.md",
    content_md: "我的修订",
    expected_version: profile!.version,
  });
  expect((await complete({ ...input, companion_name: "旧请求" })).status).toBe(200);
  expect((await hub.memoryFile("PROFILE.md"))?.content_md).toContain("我的修订");
  expect((await hub.readCompanion()).name).toBe("星星");
  expect(await displayName()).toBe("阿夏");
  const { messages } = await (
    await request("/api/chat/history", cookie)
  ).json<ChatHistoryResponse>();
  expect(messages).toHaveLength(1);
  expect(notificationCategory(messages[0]!)).toBeNull();
  expect(JSON.stringify(messages[0]?.parts[0])).toMatch(/小夏.*星星.*毕业设计/);
  expect(
    await runInDurableObject(
      hub,
      async (_, state) =>
        state.storage.sql.exec("SELECT run_answer_id FROM outbox").one().run_answer_id,
    ),
  ).toBe("onboarding:welcome");
});

it("finishes with defaults and recovers an interrupted registry rename", async () => {
  await mockAuth0();
  const cookie = cookieOf(await verify(adminEmail));
  const { me } = await bootstrap(cookie);
  const hub = getHub(bindings, me.id);
  expect(
    (await request("/api/onboarding/complete", cookie, "POST", { companion_name: "拾光" })).status,
  ).toBe(200);
  expect(await bootstrap(cookie)).toMatchObject({
    needs_onboarding: false,
    me: { display_name: me.display_name },
    companion: { quiet_mode: true, briefing_time: "07:30" },
  });
  expect((await hub.memoryFile("PROFILE.md"))?.content_md).toContain(me.display_name);
  await runInDurableObject(hub, async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO settings VALUES ('onboarding_previous_name',?,1)",
      me.display_name,
    );
    state.storage.sql.exec("UPDATE settings SET value='阿明' WHERE key='user_display_name'");
  });
  await evictDurableObject(hub);
  await hub.bootstrap();
  expect((await bootstrap(cookie)).me.display_name).toBe("阿明");
});

it("keeps existing personal memory even when the companion has no name", async () => {
  await mockAuth0();
  const cookie = cookieOf(await verify(adminEmail));
  const hub = getHub(bindings, (await bootstrap(cookie)).me.id);
  await hub.saveMemory({ path: "MEMORY.md", content_md: "旧记忆", expected_version: 1 });
  expect((await hub.bootstrap()).needs_onboarding).toBe(false);
  await request("/api/onboarding/complete", cookie, "POST", { companion_name: "星星" });
  expect((await hub.memoryFile("MEMORY.md"))?.content_md).toContain("旧记忆");
  expect(
    (await (await request("/api/chat/history", cookie)).json<ChatHistoryResponse>()).messages,
  ).toHaveLength(0);
});

it("persists empty folders and merges implicit folders while hiding protected files", async () => {
  await mockAuth0();
  const cookie = cookieOf(await verify(adminEmail));
  const hub = getHub(bindings, (await bootstrap(cookie)).me.id);
  const folders = "/api/memories/folders";
  const create = (name: string) => request(folders, cookie, "POST", { name });
  const remove = (name: string) =>
    request(folders + "/" + encodeURIComponent(name), cookie, "DELETE");
  const save = (path: string, expected_version: number) =>
    request("/api/memories/file", cookie, "PUT", {
      path,
      content_md: "一段文字",
      expected_version,
    });
  for (const name of [
    "",
    " ",
    "..",
    "a..b",
    "a/b",
    "a\\b",
    "instructions",
    "Instructions",
    "PROFILE.md",
    "MEMORY.md",
  ]) {
    expect((await create(name)).status, name).toBe(400);
  }
  expect((await create("读书")).status).toBe(201);
  expect((await create("读书")).status).toBe(409);
  expect((await create("空")).status).toBe(201);
  await evictDurableObject(hub);
  expect((await save("读书/春天.md", 0)).status).toBe(200);
  expect((await save("读书/春天.md", 0)).status).toBe(409);
  expect((await remove("读书")).status).toBe(409);
  await runInDurableObject(hub, async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO memory_files VALUES ('old/file.md','old','old','old',1,'agent',1)",
    );
  });
  expect((await create("old")).status).toBe(409);
  expect((await remove("old")).status).toBe(409);
  const tree = await hub.memoryTree();
  expect(tree.folders.map((f) => f.name).sort()).toEqual(["old", "空", "读书"].sort());
  expect(tree.folders.find((f) => f.name === "空")?.files).toEqual([]);
  expect(tree.folders.find((f) => f.name === "读书")?.files).toHaveLength(1);
  expect((await remove("空")).status).toBe(200);
  expect((await remove("空")).status).toBe(404);
  const instructions = "instructions/instructions.md";
  expect((await save(instructions, 1)).status).toBe(200);
  expect((await request("/api/memories/file?path=" + instructions, cookie)).status).toBe(200);
  expect((await save("PROFILE.md", 1)).status).toBe(200);
  expect((await save("PROFILE.md", 1)).status).toBe(409);
  expect((await request("/api/memories/file?path=PROFILE.md", cookie, "DELETE")).status).toBe(400);
});
