import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { settingsUsageSchema } from "@shiguang/shared";
import { getRegistry } from "../src/durable/household-registry";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken } from "../src/lib/session";
import { decryptSecret, encryptSecret, maskSecret } from "../src/lib/secrets";
import { sendEmail } from "../src/services/email";
import { searchWeb } from "../src/services/web";
import { localDayRange } from "../src/lib/time";
import { emptyUsage } from "../src/agent/pi-providers";

const bindings = env as unknown as Env;
const secret = () => "sk-" + crypto.randomUUID();
let admin: string;
let member: string;

beforeEach(async () => {
  await reset();
  const registry = getRegistry(bindings);
  const owner = (await registry.loginCandidate("admin@example.test"))!;
  admin = owner.id;
  await registry.activate(admin, owner.ver);
  member = (await registry.invite(admin, { email: "member@example.test" }))!.member.id;
  await registry.activate(member, 1);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function request(
  path: string,
  method = "GET",
  body?: unknown,
  caller = admin,
  care?: string,
  config = bindings,
) {
  const token = await issueSessionToken(config.SESSION_SECRET!, caller, 1);
  return app.request(
    "https://app.test/api/settings/" + path,
    {
      method,
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        ...(care ? { "X-Care-Member": care } : {}),
      },
      body: JSON.stringify(body),
    },
    config,
  );
}

async function put(path: string, body: unknown, config = bindings) {
  const response = await request(path, "PUT", body, admin, undefined, config);
  expect(response.status).toBe(200);
  return response.json();
}

function stubProvider() {
  const calls: Array<{
    url: string;
    method: string;
    authorized: boolean;
    body: Record<string, unknown>;
  }> = [];
  const state = { status: 200, key: secret(), domain: "example.test", sending: "enabled" };
  vi.stubGlobal("fetch", function (this: unknown, url: string, init?: RequestInit) {
    if (this !== globalThis) throw new TypeError("Illegal invocation");
    const req = new Request(url, init);
    if (init?.redirect !== "manual") throw new Error("Unsafe redirect");
    const authorized =
      req.headers.get("authorization") === "Bearer " + state.key ||
      req.headers.get("x-api-key") === state.key;
    calls.push({
      url: req.url,
      method: req.method,
      authorized,
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    if (state.status !== 200)
      return Promise.resolve(Response.json({ error: state.key }, { status: state.status }));
    const usage = { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 2 };
    if (req.url.endsWith("/messages"))
      return Promise.resolve(Response.json({ content: [{ type: "text", text: "收到" }], usage }));
    if (req.url.endsWith("/chat/completions"))
      return Promise.resolve(Response.json({ choices: [{ message: { content: "收到" } }], usage }));
    if (req.url.endsWith("/domains"))
      return Promise.resolve(
        Response.json({
          data: [
            { name: state.domain, status: "verified", capabilities: { sending: state.sending } },
          ],
        }),
      );
    if (req.url.endsWith("/emails")) return Promise.resolve(Response.json({ id: "sent" }));
    if (req.url.endsWith("/search"))
      return Promise.resolve(Response.json({ results: [{ title: "匹配", content: "ok" }] }));
    throw new Error("Unexpected endpoint");
  });
  return { calls, state };
}

it("uses fresh authenticated ciphertext and recovers after rotation without exposing the key", async () => {
  const key = secret();
  const a = await encryptSecret(key, "first");
  expect(a.startsWith("v1:")).toBe(true);
  expect(a === (await encryptSecret(key, "first"))).toBe(false);
  expect((await decryptSecret(a, "first")) === key).toBe(true);
  expect(maskSecret(key)).toBe("sk-..." + key.slice(-4));
  expect(maskSecret("short")).toBe("****");
  for (const value of [a, a + "x", "v2:b:c"])
    await expect(decryptSecret(value, "second")).rejects.toMatchObject({
      code: "SECRET_DECRYPT_FAILED",
    });
  await put("model", { provider: "anthropic", api_key: key });
  const registry = getRegistry(bindings);
  const before = JSON.parse((await registry.readConfig("model_config"))!);
  expect(before.api_key_enc.startsWith("v1:")).toBe(true);
  expect(JSON.stringify(before).includes(key)).toBe(false);
  await put("model", { model: "custom" });
  expect(
    JSON.parse((await registry.readConfig("model_config"))!).api_key_enc === before.api_key_enc,
  ).toBe(true);
  const text = await (await request("model")).text();
  expect(text.includes(key) || text.includes("api_key_enc")).toBe(false);
  expect(JSON.parse(text)).toMatchObject({
    source: "ui",
    configured: true,
    masked_key: maskSecret(key),
  });
  const rotated = { ...bindings, SESSION_SECRET: secret() };
  const response = await request("model", "GET", undefined, admin, undefined, rotated);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "SECRET_DECRYPT_FAILED" } });
  expect(await put("model", { api_key: secret() }, rotated)).toMatchObject({ configured: true });
});

it("allows one connector to be repaired while the other key still needs rotation", async () => {
  const { state, calls } = stubProvider();
  await put("connectors", { email: { api_key: secret() }, search: { api_key: secret() } });
  const rotated = { ...bindings, SESSION_SECRET: secret() };
  expect(await put("connectors", { search: { api_key: state.key } }, rotated)).toMatchObject({
    email: { configured: false, error: "SECRET_DECRYPT_FAILED" },
    search: { configured: true },
  });
  expect(await searchWeb(rotated, "hello")).toContain("匹配");
  expect(calls).toMatchObject([{ authorized: true }]);
  expect(await put("connectors", { email: { api_key: secret() } }, rotated)).toMatchObject({
    email: { configured: true },
    search: { configured: true },
  });
});

it("restricts household settings and permits scoped usage only for visible members", async () => {
  for (const path of ["model", "connectors"]) {
    for (const method of ["GET", "PUT", "POST"]) {
      const endpoint = path + (method === "POST" ? "/test" : "");
      const body = method === "GET" ? undefined : {};
      expect((await request(endpoint, method, body, member)).status).toBe(403);
      expect((await request(endpoint, method, body, admin, member)).status).toBe(403);
    }
  }
  expect((await request("usage", "GET", undefined, member, admin)).status).toBe(403);
  await getRegistry(bindings).update(member, { care_visible: false });
  expect((await request("usage", "GET", undefined, admin, member)).status).toBe(403);
});

it("switches model, endpoint, key and budget on a live member hub", async () => {
  const { calls, state } = stubProvider();
  const hub = getHub(bindings, member);
  await hub.bootstrap();
  const chat = () =>
    runInDurableObject(hub, async (instance) => {
      await instance.sendChat({ text: "测试", client_event_id: crypto.randomUUID() });
      await instance["waitUntilQuiescent"]();
    });
  await put("model", {
    provider: "anthropic",
    api_key: state.key,
    model: "alpha",
    daily_token_budget: 10,
  });
  await chat();
  expect(calls).toMatchObject([
    { url: "https://api.anthropic.com/v1/messages", authorized: true, body: { model: "alpha" } },
  ]);
  await chat();
  expect(calls).toHaveLength(1);
  const usage = await (await request("usage", "GET", undefined, admin, member)).json();
  expect(usage).toMatchObject({
    today: { input_tokens: 7, output_tokens: 3, total_tokens: 10, calls: 1 },
    daily_token_budget: 10,
    budget_exhausted: true,
  });
  state.key = secret();
  await put("model", {
    provider: "openai_compatible",
    base_url: "https://gateway.example.test/v1",
    model: "beta",
    api_key: state.key,
    daily_token_budget: null,
  });
  await chat();
  expect(calls.at(-1)).toMatchObject({
    url: "https://gateway.example.test/v1/chat/completions",
    authorized: true,
    body: { model: "beta" },
  });
  expect(calls).toHaveLength(2);
  await put("model", { api_key: "" });
  await chat();
  expect(calls).toHaveLength(2);
  expect(await (await request("model")).json()).toMatchObject({ provider: "mock", source: "none" });
});

it("resolves a new sender and provider after approval on the same conversation", async () => {
  const { state, calls } = stubProvider();
  const hub = getHub(bindings, admin);
  await put("connectors", { email: { api_key: secret(), from_email: "old@example.test" } });
  const approval = await runInDurableObject(hub, async (instance) => {
    const args = { to: "recipient@example.test", subject: "test", body: "test" };
    await instance.sendChat({
      text: "[mock]" + JSON.stringify({ tools: [{ tool: "send_email", args }] }),
    });
    await instance["waitUntilQuiescent"]();
    return (await instance.inspectorOverview(10)).pending_approvals[0]!.id;
  });
  expect(calls).toHaveLength(0);
  await put("connectors", { email: { api_key: state.key, from_email: "new@example.test" } });
  await put("model", { provider: "openai", model: "after-approval", api_key: state.key });
  await runInDurableObject(hub, async (instance) => {
    await instance.resolveApproval(approval, { decision: "approve" });
    await instance["waitUntilQuiescent"]();
  });
  expect(calls).toMatchObject([
    { url: "https://api.resend.com/emails", authorized: true, body: { from: "new@example.test" } },
    {
      url: "https://api.openai.com/v1/chat/completions",
      authorized: true,
      body: { model: "after-approval" },
    },
  ]);
});

it("refreshes scheduled runs, Dreaming and non-streaming completions on a warm hub", async () => {
  const { state, calls } = stubProvider();
  const hub = getHub(bindings, member);
  const routine = await hub.createRoutineItem({
    title: "测试",
    prompt: "测试例程",
    cron_expr: "* * * * *",
  });
  await put("model", { provider: "anthropic", model: "scheduled", api_key: state.key });
  await runInDurableObject(hub, async (instance) => {
    await instance["db"].run(
      "UPDATE routines SET next_run_at=? WHERE id=?",
      Date.now() - 1,
      routine.id,
    );
    await instance.alarm();
    await instance["waitUntilQuiescent"]();
  });
  expect(calls.some((call) => call.authorized && call.body.model === "scheduled")).toBe(true);
  calls.length = 0;
  state.key = secret();
  await put("model", { model: "dream", api_key: state.key });
  await runInDurableObject(hub, async (instance) => {
    await instance.triggerDreaming();
    await instance["waitUntilQuiescent"]();
  });
  expect(calls.some((call) => call.authorized && call.body.model === "dream")).toBe(true);
  await put("model", { model: "briefing" });
  await hub.generateBriefing();
  expect(calls.at(-1)).toMatchObject({ authorized: true, body: { model: "briefing" } });
});

it("rejects cross-origin key reuse and restores environment routing on clear", async () => {
  const { state, calls } = stubProvider();
  const config = {
    ...bindings,
    LLM_PROVIDER: "openai",
    LLM_BASE_URL: "https://env.example.test/v1",
    LLM_API_KEY: state.key,
  };
  const other = { provider: "openai_compatible", base_url: "https://other.example.test/v1" };
  expect((await request("model/test", "POST", other, admin, undefined, config)).status).toBe(400);
  await put("model", { ...other, api_key: secret() }, config);
  expect(
    (
      await request(
        "model/test",
        "POST",
        { base_url: "https://third.example.test/v1" },
        admin,
        undefined,
        config,
      )
    ).status,
  ).toBe(400);
  expect(calls).toHaveLength(0);
  expect(await put("model", { api_key: "" }, config)).toMatchObject({
    source: "env",
    base_url: config.LLM_BASE_URL,
  });
  await request("model/test", "POST", {}, admin, undefined, config);
  expect(calls).toMatchObject([
    { url: "https://env.example.test/v1/chat/completions", authorized: true },
  ]);
});

it("applies connector changes independently, masks secrets and reverts to environment values", async () => {
  const { state, calls } = stubProvider();
  const fallback = secret();
  const config = {
    ...bindings,
    RESEND_API_KEY: fallback,
    TAVILY_API_KEY: fallback,
    LLM_PROVIDER: "anthropic",
    ANTHROPIC_API_KEY: fallback,
  };
  const input = {
    to: "recipient@example.test",
    subject: "test",
    body: "approved",
    idempotencyKey: "approval:test" as const,
  };
  await put(
    "connectors",
    { email: { api_key: state.key, from_email: "sender@example.test", enabled: true } },
    config,
  );
  await put("connectors", { search: { api_key: state.key, enabled: true } }, config);
  const text = await (await request("connectors")).text();
  expect(text.includes(state.key) || text.includes("api_key_enc")).toBe(false);
  expect((await getRegistry(bindings).readConfig("connectors_config"))!.includes(state.key)).toBe(
    false,
  );
  expect((await sendEmail(config, input)).ok).toBe(true);
  expect(await searchWeb(config, "hello")).toContain("匹配");
  expect(calls).toMatchObject([
    { authorized: true, body: { from: "sender@example.test" } },
    { authorized: true, body: { query: "hello" } },
  ]);
  await put("connectors", { email: { enabled: false }, search: { enabled: false } }, config);
  expect((await sendEmail(config, input)).ok).toBe(false);
  await searchWeb(config, "off");
  expect(calls).toHaveLength(2);
  state.key = fallback;
  expect(
    await put(
      "connectors",
      { email: { api_key: "", enabled: true }, search: { api_key: "", enabled: true } },
      config,
    ),
  ).toMatchObject({ email: { source: "env" }, search: { source: "env" } });
  await sendEmail(config, input);
  await searchWeb(config, "again");
  expect(calls.slice(2)).toMatchObject([{ authorized: true }, { authorized: true }]);
  await put("model", { provider: "anthropic", api_key: secret() }, config);
  expect(await put("model", { api_key: "" }, config)).toMatchObject({
    source: "env",
    masked_key: maskSecret(fallback),
  });
  expect(
    await (await request("model/test", "POST", {}, admin, undefined, config)).json(),
  ).toMatchObject({ ok: true });
  expect(calls.at(-1)?.authorized).toBe(true);
});

it.each([
  ["anthropic", "https://api.anthropic.com/v1/messages"],
  ["openai", "https://api.openai.com/v1/chat/completions"],
  ["openai_compatible", "https://proxy.example.test/v1/chat/completions"],
  ["email", "https://api.resend.com/domains"],
  ["search", "https://api.tavily.com/search"],
])(
  "probes %s with temporary and saved values while rejecting upstream errors",
  async (provider, url) => {
    const { calls, state } = stubProvider();
    const connector = provider === "email" || provider === "search";
    const path = connector ? "connectors" : "model";
    const fields = connector
      ? { api_key: state.key, ...(provider === "email" ? { from_email: "me@example.test" } : {}) }
      : {
          api_key: state.key,
          provider,
          model: "small",
          ...(provider === "openai_compatible"
            ? { base_url: "https://proxy.example.test/v1" }
            : {}),
        };
    const selector = connector ? { connector: provider } : {};
    const probe = async (body: unknown) => {
      const response = await request(path + "/test", "POST", body);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text.includes(state.key)).toBe(false);
      return JSON.parse(text);
    };
    expect(await probe({ ...selector, ...fields })).toMatchObject({
      ok: true,
      latency_ms: expect.any(Number),
      ...(connector ? {} : { model: "small" }),
    });
    expect(calls).toMatchObject([
      { url, method: provider === "email" ? "GET" : "POST", authorized: true },
    ]);
    if (!connector) expect(calls[0]?.body.max_tokens).toBe(1);
    if (provider === "search") expect(calls[0]?.body.max_results).toBe(1);
    expect(
      await getRegistry(bindings).readConfig(connector ? "connectors_config" : "model_config"),
    ).toBeNull();
    await put(path, connector ? { [provider]: fields } : fields);
    expect(await probe(selector)).toMatchObject({ ok: true });
    for (const status of [401, 403, 302]) {
      state.status = status;
      expect(await probe(selector)).toMatchObject({ ok: false, error: expect.any(String) });
    }
    expect(calls).toHaveLength(5);
    expect(calls.every((call) => call.url === url && call.authorized)).toBe(true);
    if (provider === "email") {
      state.status = 200;
      state.sending = "disabled";
      expect(await probe(selector)).toMatchObject({ ok: false });
      state.domain = "other.test";
      state.sending = "enabled";
      expect(await probe(selector)).toMatchObject({ ok: false });
    }
  },
);

it("counts local days, old traces, cached input and circuit state per hub", async () => {
  const hub = getHub(bindings, member);
  await runInDurableObject(hub, async (instance) => {
    await instance.bootstrap();
    const [start] = localDayRange("Asia/Shanghai", instance["now"]());
    for (const age of [1, 6, 7, 29, 30]) {
      await instance["db"].run(
        `INSERT INTO run_traces(id,session_id,trigger_source,tokens_used,outcome,created_at)
        VALUES(?, 'main','chat',10,'silent',?)`,
        String(age),
        start - (age - 1) * 86400000 - 1,
      );
    }
    await instance["guard"].observe(
      {
        stopReason: "error",
        errorMessage: "billing",
        usage: { ...emptyUsage(), input: 3, output: 2, totalTokens: 5 },
      },
      "briefing",
    );
  });
  const usage = async (caller: string, care?: string) =>
    settingsUsageSchema.parse(
      await (await request("usage", "GET", undefined, caller, care)).json(),
    );
  const result = await usage(member);
  expect(result).toEqual(await usage(admin, member));
  expect(result).toMatchObject({
    today: { input_tokens: 3, output_tokens: 2, total_tokens: 5, calls: 1 },
    last_7_days: { total_tokens: 25, calls: 3 },
    last_30_days: { total_tokens: 45, calls: 5, unclassified_tokens: 40 },
    circuit_open: true,
  });
  expect(result.daily).toHaveLength(30);
  expect(result.daily.at(-2)?.total_tokens).toBe(10);
  expect((await usage(admin)).last_30_days.total_tokens).toBe(0);
});
