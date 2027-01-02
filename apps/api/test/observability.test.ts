import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  detailedHealthResponseSchema,
  machineInstallationSchema,
  processLivenessResponseSchema,
  publicHealthResponseSchema,
} from "@shiguang/shared";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { emptyUsage } from "../src/agent/pi-providers";
import { ModelGuard, type ModelGuardStore } from "../src/durable/model-guard";
import {
  deleteSetting,
  getSetting,
  getSettingNumber,
  setSetting,
} from "../src/durable/repos/settings";
import { accrueUsage, recordRunTrace, tokensInRange } from "../src/durable/repos/usage";
import { getHub } from "../src/durable/user-hub";

const guardStore: ModelGuardStore = {
  getSetting,
  getSettingNumber,
  setSetting,
  deleteSetting,
  accrueUsage,
  recordRunTrace,
  tokensInRange,
};
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { errorResponse } from "../src/lib/errors";
import {
  addLogSink,
  createLogger,
  redactString,
  redactValue,
  type StructuredLogEntry,
} from "../src/lib/logger";

const bindings = env as unknown as Env;

const loginOwner = async (customEnv: Env = bindings): Promise<string> => {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: customEnv.APP_PASSCODE }),
    },
    customEnv,
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

beforeEach(async () => {
  await reset();
});

describe("Structured logging, privacy redaction, and safe errors", () => {
  it("emits structured events with correlationId, version, event, durationMs, and errorCategory while redacting all sensitive fields", () => {
    const captured: StructuredLogEntry[] = [];
    const logger = createLogger({
      correlationId: "corr_test_123456",
      version: "0.1.0-test",
      sink: (entry) => captured.push(entry),
    });

    logger.error("feishu.outbound_failed", {
      durationMs: 42,
      errorCategory: "upstream_feishu",
      errorCode: "UPSTREAM_502",
      meta: {
        token: "t-secret-feishu-token",
        api_key: "sk-ant-api03-verysecretkey1234567890",
        authorization: "Bearer sk-live-abcdef1234567890",
        body: "这是私人消息正文不能进日志",
        prompt: "主人私人提示词",
        url: "https://open.feishu.cn/open-apis/im/v1/messages?receive_id=ou_123&token=secret_query_val",
        share_url: "https://shiguang.example/share/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde",
        raw_response: '{"err":"raw upstream dump with sk-1234567890abcdef"}',
        jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
        mouse: { x: 120, y: 340, action: "click" },
        key_event: "MySecretPassword123!",
        safe_count: 3,
      },
    });

    expect(captured).toHaveLength(1);
    const entry = captured[0]!;
    expect(entry.correlationId).toBe("corr_test_123456");
    expect(entry.version).toBe("0.1.0-test");
    expect(entry.event).toBe("feishu.outbound_failed");
    expect(entry.durationMs).toBe(42);
    expect(entry.errorCategory).toBe("upstream_feishu");
    expect(entry.meta?.safe_count).toBe(3);

    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain("t-secret-feishu-token");
    expect(serialized).not.toContain("sk-ant-api03-verysecretkey1234567890");
    expect(serialized).not.toContain("sk-live-abcdef1234567890");
    expect(serialized).not.toContain("这是私人消息正文不能进日志");
    expect(serialized).not.toContain("主人私人提示词");
    expect(serialized).not.toContain("secret_query_val");
    expect(serialized).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde");
    expect(serialized).not.toContain("raw upstream dump");
    expect(serialized).not.toContain("MySecretPassword123!");
    expect(serialized).not.toContain("340");
  });

  it("redacts tokens, query strings, share URLs, data URLs, and binary takeover payloads in strings and objects", () => {
    const raw =
      "Failed calling https://api.openai.com/v1/chat?api_key=sk-1234567890abcdef with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456 and /share/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    const cleaned = redactString(raw);
    expect(cleaned).not.toContain("sk-1234567890abcdef");
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde");
    expect(cleaned).not.toContain("/9j/4AAQSkZJRg==");

    const obj = redactValue({
      screenshot: "data:image/png;base64,AAAA",
      pixels: new ArrayBuffer(16),
      text_input: "secret user typing",
      nested: { passcode: "my-passcode" },
    });
    const text = JSON.stringify(obj);
    expect(text).not.toContain("AAAA");
    expect(text).not.toContain("secret user typing");
    expect(text).not.toContain("my-passcode");
  });

  it("masks unhandled internal error messages, stacks, and credentials in errorResponse while logging structured error", async () => {
    const logs: StructuredLogEntry[] = [];
    const unsubscribe = addLogSink((entry) => logs.push(entry));
    try {
      const boom = new Error(
        "Upstream 500 from https://api.anthropic.com/v1/messages?key=sk-ant-secret99999999: raw body with private user text",
      );
      boom.stack = "Error: secret\n    at secretFunction (apps/api/src/durable/user-hub.ts:99:1)";

      const res = errorResponse(boom, {
        correlationId: "corr_err_001",
        version: "0.1.0",
        durationMs: 17,
        method: "POST",
        path: "/api/chat/send",
      });

      expect(res.status).toBe(500);
      expect(res.headers.get("X-Correlation-Id")).toBe("corr_err_001");
      const body = await res.json<{
        error: { code: string; message: string; correlation_id?: string };
      }>();
      expect(body.error.code).toBe("INTERNAL");
      expect(body.error.correlation_id).toBe("corr_err_001");
      expect(body.error.message).not.toContain("sk-ant-secret99999999");
      expect(body.error.message).not.toContain("api.anthropic.com");
      expect(body.error.message).not.toContain("raw body");
      expect(body.error.message).not.toContain("user-hub.ts");
      expect(JSON.stringify(body)).not.toContain("stack");

      const logged = logs.find((l) => l.correlationId === "corr_err_001");
      expect(logged).toBeDefined();
      expect(logged?.version).toBe("0.1.0");
      expect(logged?.durationMs).toBe(17);
      expect(logged?.errorCategory).toBe("internal");
      expect(JSON.stringify(logged)).not.toContain("sk-ant-secret99999999");
      expect(JSON.stringify(logged)).not.toContain("at secretFunction");
    } finally {
      unsubscribe();
    }
  });

  it("propagates X-Correlation-Id, logs HTTP events with durationMs & errorCategory, and redacts share tokens and query strings", async () => {
    const logs: StructuredLogEntry[] = [];
    const unsubscribe = addLogSink((entry) => logs.push(entry));
    try {
      const shareRes = await app.request(
        "/share/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde?token=query_secret_999",
        { headers: { "x-correlation-id": "corr_http_share_01" } },
        bindings,
      );
      expect(shareRes.status).toBe(404);
      expect(shareRes.headers.get("X-Correlation-Id")).toBe("corr_http_share_01");

      const authRes = await app.request(
        "/api/bootstrap?passcode=leak_test",
        { headers: { "x-correlation-id": "corr_http_auth_02" } },
        bindings,
      );
      expect(authRes.status).toBe(401);
      expect(authRes.headers.get("X-Correlation-Id")).toBe("corr_http_auth_02");
      const authBody = await authRes.json<{
        error: { code: string; message: string; correlation_id?: string };
      }>();
      expect(authBody.error.code).toBe("UNAUTHORIZED");
      expect(authBody.error.correlation_id).toBe("corr_http_auth_02");

      const shareLog = logs.find(
        (l) => l.correlationId === "corr_http_share_01" && l.event === "http.request",
      );
      expect(shareLog).toBeDefined();
      expect(shareLog?.path).toBe("/share/[REDACTED]");
      expect(shareLog?.errorCategory).toBe("not_found");
      expect(shareLog?.durationMs).toBeGreaterThanOrEqual(0);

      const authLog = logs.find(
        (l) => l.correlationId === "corr_http_auth_02" && l.event === "http.error",
      );
      expect(authLog).toBeDefined();
      expect(authLog?.errorCategory).toBe("auth");

      const allSerialized = JSON.stringify(logs);
      expect(allSerialized).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde");
      expect(allSerialized).not.toContain("query_secret_999");
      expect(allSerialized).not.toContain("leak_test");
    } finally {
      unsubscribe();
    }
  });
});

describe("Health probing: liveness vs dependency health & public vs owner-only details", () => {
  it("distinguishes process liveness from ok/degraded/unknown dependency states and restricts detailed diagnostics to owner", async () => {
    // Public liveness works unauthenticated
    const liveRes = await app.request("/api/health/live", {}, bindings);
    expect(liveRes.status).toBe(200);
    const liveBody = processLivenessResponseSchema.parse(await liveRes.json());
    expect(liveBody.process).toBe("ok");

    // Public /api/health returns minimal non-sensitive status only
    const pubHealthy = await app.request("/api/health", {}, bindings);
    expect(pubHealthy.status).toBe(200);
    const healthyJson = await pubHealthy.json<Record<string, unknown>>();
    const parsedHealthy = publicHealthResponseSchema.parse(healthyJson);
    expect(parsedHealthy.status).toBe("ok");
    expect(parsedHealthy.process).toBe("ok");
    expect(parsedHealthy.dependencies).toBe("ok");
    expect(Object.keys(healthyJson).sort()).toEqual([
      "dependencies",
      "process",
      "status",
      "timestamp",
      "version",
    ]);

    // Detailed diagnostics require owner authentication
    const unauthDetails = await app.request("/api/health/details", {}, bindings);
    expect(unauthDetails.status).toBe(401);

    const cookie = await loginOwner();
    const detailsRes = await app.request(
      "/api/health/details",
      { headers: { cookie, "x-correlation-id": "corr_health_det_01" } },
      bindings,
    );
    expect(detailsRes.status).toBe(200);
    const details = detailedHealthResponseSchema.parse(await detailsRes.json());
    expect(details.correlation_id).toBe("corr_health_det_01");
    expect(details.checks.sqlite.status).toBe("ok");
    expect(details.checks.r2.status).toBe("ok");
    expect(details.checks.model.status).toBe("ok");
    expect(details.checks.scheduler.status).toBe("ok");
    expect(details.checks.backup).toMatchObject({ status: "unknown", wired: true });

    // Unconfigured / unverified model -> dependency health is "unknown", process is still "ok"
    const setUnconfigured = await app.request(
      "/api/settings/model",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ provider: "openai", model: "gpt-4o" }),
      },
      bindings,
    );
    expect(setUnconfigured.status).toBe(200);
    const unknownRes = await app.request("/api/health", {}, bindings);
    expect(unknownRes.status).toBe(200);
    const unknownBody = publicHealthResponseSchema.parse(await unknownRes.json());
    expect(unknownBody.process).toBe("ok");
    expect(unknownBody.dependencies).toBe("unknown");
    expect(unknownBody.status).toBe("unknown");

    // Restore mock model -> dependency health returns to "ok"
    const restoreMock = await app.request(
      "/api/settings/model",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ provider: "mock" }),
      },
      bindings,
    );
    expect(restoreMock.status).toBe(200);

    // Synthetic R2 failure -> /api/health returns 503 degraded while /api/health/live stays 200 ok
    const brokenR2Env: Env = {
      ...bindings,
      MEDIA: {
        ...bindings.MEDIA,
        head: async () => {
          throw new Error("R2 outage with secret https://r2.internal?token=r2_secret");
        },
      } as unknown as R2Bucket,
    };
    const liveDuringR2Fault = await app.request("/health/live", {}, brokenR2Env);
    expect(liveDuringR2Fault.status).toBe(200);

    const degradedPub = await app.request("/health", {}, brokenR2Env);
    expect(degradedPub.status).toBe(503);
    const degradedPubBody = publicHealthResponseSchema.parse(await degradedPub.json());
    expect(degradedPubBody.process).toBe("ok");
    expect(degradedPubBody.dependencies).toBe("degraded");
    expect(degradedPubBody.status).toBe("degraded");
    expect(JSON.stringify(degradedPubBody)).not.toContain("r2_secret");

    const degradedDetails = await app.request(
      "/api/health/details",
      { headers: { cookie } },
      brokenR2Env,
    );
    expect(degradedDetails.status).toBe(503);
    const degradedDetailsBody = detailedHealthResponseSchema.parse(await degradedDetails.json());
    expect(degradedDetailsBody.checks.r2.status).toBe("degraded");
    expect(degradedDetailsBody.checks.r2.error_category).toBe("storage_r2");
    expect(JSON.stringify(degradedDetailsBody)).not.toContain("r2_secret");
  });
});

describe("Synthetic faults and recovery observability across model, Feishu, R2, and machine paths", () => {
  it("observes model outage & recovery without leaking prompts, API keys, or raw upstream bodies in logs or run_traces", async () => {
    const hub = getHub(bindings);
    const cookie = await loginOwner();
    // Inject synthetic upstream model failure into ModelGuard inside DO
    let shouldFail = true;
    const doLogs = await runInDurableObject(hub, async (_instance, state) => {
      const captured: StructuredLogEntry[] = [];
      const unsubscribe = addLogSink((entry) => captured.push(entry));
      try {
        const db = new DurableObjectSqliteDatabase(state.storage);
        let now = Date.parse("2026-12-28T10:00:00.000Z");
        const guard = new ModelGuard(db, {
          store: guardStore,
          now: () => now,
          timezone: "Asia/Shanghai",
          notify: async (id, text) => {
            createLogger({ correlationId: id, version: "0.1.0" }).warn("model.outage_entered", {
              errorCategory: "upstream_model",
              detail: text,
            });
          },
          recovered: async (since) => {
            createLogger({ correlationId: `outage:${since}`, version: "0.1.0" }).info(
              "model.recovered",
              { errorCategory: "none", detail: "model_recovered" },
            );
          },
          complete: async () => {
            if (shouldFail) {
              throw new Error(
                "HTTP 502 from https://api.openai.com/v1/chat?api_key=sk-model-secret-999: raw_prompt=我的私人秘密",
              );
            }
            return {
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              api: "shiguang-test",
              provider: "test",
              model: "test-model",
              stopReason: "stop",
              usage: emptyUsage(),
              timestamp: now,
            };
          },
        });

        // 3 failures trigger outage hold
        for (let i = 0; i < 3; i++) {
          await expect(
            guard.text(`run_fault_${i}`, "私人系统提示词", "私人正文内容", 16),
          ).rejects.toThrow();
        }
        expect(await guard.isHeld()).toBe(true);

        // Advance clock past probe interval & recover
        shouldFail = false;
        now += 6 * 60_000;
        const probeResult = await guard.probe("alarm");
        expect(probeResult).toBe("recovered");
        expect(await guard.isHeld()).toBe(false);
        return captured;
      } finally {
        unsubscribe();
      }
    });

    // Health details should reflect healthy after recovery
    const detailsRes = await app.request("/api/health/details", { headers: { cookie } }, bindings);
    expect(detailsRes.status).toBe(200);
    const details = detailedHealthResponseSchema.parse(await detailsRes.json());
    expect(details.checks.model.status).toBe("ok");

    // Check run_traces in inspector overview contain no private prompts or keys
    const overviewRes = await app.request(
      "/api/inspector/overview",
      { headers: { cookie } },
      bindings,
    );
    const overviewText = await overviewRes.text();
    expect(overviewText).not.toContain("sk-model-secret-999");
    expect(overviewText).not.toContain("我的私人秘密");
    expect(overviewText).not.toContain("私人系统提示词");
    expect(overviewText).not.toContain("私人正文内容");

    expect(doLogs.some((l) => l.event === "model.outage_entered")).toBe(true);
    expect(doLogs.some((l) => l.event === "model.recovered")).toBe(true);
    const serialized = JSON.stringify(doLogs);
    expect(serialized).not.toContain("sk-model-secret-999");
    expect(serialized).not.toContain("我的私人秘密");
    expect(serialized).not.toContain("私人系统提示词");
    expect(serialized).not.toContain("私人正文内容");
  });

  it("observes Feishu webhook & outbound faults and recovery while redacting tokens, secrets, and message bodies", async () => {
    const logs: StructuredLogEntry[] = [];
    const unsubscribe = addLogSink((entry) => logs.push(entry));
    const hub = getHub(bindings);
    try {
      const cookie = await loginOwner();
      // Configure Feishu with synthetic secrets
      const saveRes = await app.request(
        "/api/settings/capabilities/feishu",
        {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            app_id: "cli_feishu_app_123",
            app_secret: "feishu_app_secret_topsecret_888",
            verification_token: "feishu_verify_tok_777",
            allowed_open_id: "ou_1",
          }),
        },
        bindings,
      );
      expect(saveRes.status).toBe(200);

      // 1. Bad verification token fault
      const badWebhook = await app.request(
        "/api/channels/feishu/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-correlation-id": "corr_feishu_bad_01",
          },
          body: JSON.stringify({
            header: {
              event_id: "evt_bad_1",
              event_type: "im.message.receive_v1",
              token: "wrong_token_attempt_999",
            },
            event: {
              sender: { sender_id: { open_id: "ou_1" }, sender_type: "user" },
              message: {
                message_id: "msg_1",
                chat_id: "oc_1",
                chat_type: "p2p",
                message_type: "text",
                content: JSON.stringify({ text: "飞书敏感消息正文不应该泄露" }),
              },
            },
          }),
        },
        bindings,
      );
      expect(badWebhook.status).toBe(403);

      // 2. Upstream Feishu outbound fault -> then recovery inside DO isolate
      await runInDurableObject(hub, async () => {
        (globalThis as { __origFetch?: typeof fetch }).__origFetch = globalThis.fetch;
        (globalThis as { __feishuShouldFail?: boolean }).__feishuShouldFail = true;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("open.feishu.cn/open-apis/auth/v3/tenant_access_token")) {
            if ((globalThis as { __feishuShouldFail?: boolean }).__feishuShouldFail) {
              return new Response(
                JSON.stringify({
                  code: 99991,
                  msg: "upstream error https://open.feishu.cn/secret?token=t-leak-feishu-000",
                }),
                { status: 502, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(
              JSON.stringify({
                code: 0,
                tenant_access_token: "t-real-feishu-token-123",
                expire: 7200,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { message_id: "om_reply_1" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch;
      });

      const okWebhook1 = await app.request(
        "/api/channels/feishu/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-correlation-id": "corr_feishu_ok_01",
          },
          body: JSON.stringify({
            header: {
              event_id: "evt_feishu_fault_1",
              event_type: "im.message.receive_v1",
              token: "feishu_verify_tok_777",
            },
            event: {
              sender: { sender_id: { open_id: "ou_1" }, sender_type: "user" },
              message: {
                message_id: "msg_f1",
                chat_id: "oc_chat_1",
                chat_type: "p2p",
                message_type: "text",
                content: JSON.stringify({ text: "飞书敏感消息正文不应该泄露" }),
              },
            },
          }),
        },
        bindings,
      );
      expect(okWebhook1.status).toBe(200);

      await expect
        .poll(
          async () => {
            const res = await app.request("/api/health/details", { headers: { cookie } }, bindings);
            const parsed = detailedHealthResponseSchema.parse(await res.json());
            return parsed.recent_events.some((e) => e.event === "feishu.outbound_failed");
          },
          { timeout: 6_000 },
        )
        .toBe(true);
      const degradedDetails = detailedHealthResponseSchema.parse(
        await (await app.request("/api/health/details", { headers: { cookie } }, bindings)).json(),
      );
      expect(degradedDetails.checks.feishu.status).toBe("degraded");

      // Now recover upstream Feishu
      await runInDurableObject(hub, async () => {
        (globalThis as { __feishuShouldFail?: boolean }).__feishuShouldFail = false;
      });

      const okWebhook2 = await app.request(
        "/api/channels/feishu/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-correlation-id": "corr_feishu_rec_02",
          },
          body: JSON.stringify({
            header: {
              event_id: "evt_feishu_recover_2",
              event_type: "im.message.receive_v1",
              token: "feishu_verify_tok_777",
            },
            event: {
              sender: { sender_id: { open_id: "ou_1" }, sender_type: "user" },
              message: {
                message_id: "msg_f2",
                chat_id: "oc_chat_1",
                chat_type: "p2p",
                message_type: "text",
                content: JSON.stringify({ text: "第二条飞书私人消息" }),
              },
            },
          }),
        },
        bindings,
      );
      expect(okWebhook2.status).toBe(200);

      await expect
        .poll(
          async () => {
            const res = await app.request("/api/health/details", { headers: { cookie } }, bindings);
            const parsed = detailedHealthResponseSchema.parse(await res.json());
            return parsed.recent_events.some((e) => e.event === "feishu.outbound_sent");
          },
          { timeout: 6_000 },
        )
        .toBe(true);
      const recoveredDetails = detailedHealthResponseSchema.parse(
        await (await app.request("/api/health/details", { headers: { cookie } }, bindings)).json(),
      );

      expect(recoveredDetails.checks.feishu.status).toBe("ok");
      expect(
        recoveredDetails.recent_events.some((e) => e.event === "feishu.webhook_rejected"),
      ).toBe(true);
      expect(recoveredDetails.recent_events.some((e) => e.event === "feishu.outbound_failed")).toBe(
        true,
      );

      const allText = JSON.stringify({ logs, details: recoveredDetails });
      expect(allText).not.toContain("feishu_app_secret_topsecret_888");
      expect(allText).not.toContain("feishu_verify_tok_777");
      expect(allText).not.toContain("wrong_token_attempt_999");
      expect(allText).not.toContain("t-leak-feishu-000");
      expect(allText).not.toContain("t-real-feishu-token-123");
      expect(allText).not.toContain("飞书敏感消息正文不应该泄露");
      expect(allText).not.toContain("第二条飞书私人消息");
    } finally {
      await runInDurableObject(hub, async () => {
        const orig = (globalThis as { __origFetch?: typeof fetch }).__origFetch;
        if (orig) globalThis.fetch = orig;
      });
      unsubscribe();
    }
  });

  it("observes file/R2 failure and recovery safely without leaking R2 URLs, credentials, or stack traces", async () => {
    const logs: StructuredLogEntry[] = [];
    const unsubscribe = addLogSink((entry) => logs.push(entry));
    try {
      const cookie = await loginOwner();
      const uploadForm = new FormData();
      uploadForm.set("file", new File(["私人附件文本内容"], "note.txt", { type: "text/plain" }));
      const uploadRes = await app.request(
        "/api/moments/media",
        { method: "POST", headers: { cookie }, body: uploadForm },
        bindings,
      );
      expect(uploadRes.status).toBe(201);
      const uploaded = await uploadRes.json<{ r2_key: string }>();
      const mediaKey = uploaded.r2_key;

      const faultyR2Env: Env = {
        ...bindings,
        MEDIA: {
          ...bindings.MEDIA,
          get: async () => {
            const err = new Error(
              "R2 get failed at https://r2.cloudflarestorage.com/shiguang?X-Amz-Credential=R2_SECRET_ACCESS_KEY_999",
            );
            err.stack = "Error: R2 get failed\n    at secretR2Driver (internal.ts:44:9)";
            throw err;
          },
          head: async () => {
            throw new Error("R2 head outage");
          },
        } as unknown as R2Bucket,
      };

      const failRes = await app.request(
        `/api/media/${mediaKey}`,
        { headers: { cookie, "x-correlation-id": "corr_r2_fault_01" } },
        faultyR2Env,
      );
      expect(failRes.status).toBe(503);
      const failBody = await failRes.json<{
        error: { code: string; message: string; correlation_id?: string };
      }>();
      expect(failBody.error.code).toBe("R2_UNAVAILABLE");
      expect(failBody.error.correlation_id).toBe("corr_r2_fault_01");
      expect(JSON.stringify(failBody)).not.toContain("R2_SECRET_ACCESS_KEY_999");
      expect(JSON.stringify(failBody)).not.toContain("secretR2Driver");

      const r2FaultLog = logs.find(
        (l) => l.correlationId === "corr_r2_fault_01" && l.errorCategory === "storage_r2",
      );
      expect(r2FaultLog).toBeDefined();
      expect(JSON.stringify(logs)).not.toContain("R2_SECRET_ACCESS_KEY_999");
      expect(JSON.stringify(logs)).not.toContain("secretR2Driver");

      // Recovery: normal R2 serves file and /api/health returns 200 ok
      const recoveredRes = await app.request(
        `/api/media/${mediaKey}`,
        { headers: { cookie, "x-correlation-id": "corr_r2_rec_02" } },
        bindings,
      );
      expect(recoveredRes.status).toBe(200);
      expect(await recoveredRes.text()).toBe("私人附件文本内容");

      const healthAfter = await app.request("/api/health", {}, bindings);
      expect(healthAfter.status).toBe(200);
    } finally {
      unsubscribe();
    }
  });

  it("observes machine disconnect/RPC fault and recovery while keeping takeover pixels/input and tokens out of logs", async () => {
    const logs: StructuredLogEntry[] = [];
    const unsubscribe = addLogSink((entry) => logs.push(entry));
    try {
      const cookie = await loginOwner();
      const origin = "https://local.example";

      const installRes = await app.request(
        `${origin}/api/settings/capabilities/machines/installations`,
        {
          method: "POST",
          headers: { origin, cookie, "content-type": "application/json" },
          body: JSON.stringify({ role: "server" }),
        },
        bindings,
      );
      const install = machineInstallationSchema.parse(await installRes.json());
      const pairRes = await app.request(
        `${origin}/api/machine/pair`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pairing_code: install.pairing_code, hostname: "vps-obs" }),
        },
        bindings,
      );
      const { node_id, token, ws_path } = await pairRes.json<{
        node_id: string;
        token: string;
        ws_path: string;
      }>();

      // Connect machine socket and send hello
      const wsRes = await app.request(
        `${origin}${ws_path}`,
        { headers: { authorization: `Bearer ${token}`, upgrade: "websocket" } },
        bindings,
      );
      expect(wsRes.status).toBe(101);
      const daemonWs = wsRes.webSocket!;
      daemonWs.binaryType = "arraybuffer";
      daemonWs.accept();
      daemonWs.send(
        JSON.stringify({
          type: "hello",
          hostname: "vps-obs",
          platform: "linux",
          nodeVersion: "v1.0.0",
          workspace: "/w",
          protocolVersion: 2,
          capabilities: ["stat", "browser", "browser.view", "view.release"],
          autoUpdate: true,
        }),
      );

      await expect
        .poll(
          async () => {
            const res = await app.request("/api/health/details", { headers: { cookie } }, bindings);
            const parsed = detailedHealthResponseSchema.parse(await res.json());
            return parsed.recent_events.some((e) => e.event === "machine.connected");
          },
          { timeout: 5_000 },
        )
        .toBe(true);

      // Register RPC listener BEFORE opening takeover view
      const rpcReqPromise = new Promise<{ id: string; params: { viewId: string } }>((resolve) => {
        daemonWs.addEventListener("message", (e) => resolve(JSON.parse(String(e.data))), {
          once: true,
        });
      });

      // Open browser takeover view and relay JPEG bytes + keyboard input
      const viewRes = await app.request(
        `${origin}/api/settings/capabilities/machines/${node_id}/view?kind=browser&mode=control`,
        { headers: { origin, cookie, upgrade: "websocket" } },
        bindings,
      );
      expect(viewRes.status).toBe(101);
      const ownerViewWs = viewRes.webSocket!;
      ownerViewWs.binaryType = "arraybuffer";
      ownerViewWs.accept();

      const rpcReq = await rpcReqPromise;
      const daemonViewRes = await app.request(
        `${origin}${ws_path}?viewId=${rpcReq.params.viewId}`,
        { headers: { authorization: `Bearer ${token}`, upgrade: "websocket" } },
        bindings,
      );
      expect(daemonViewRes.status).toBe(101);
      const daemonViewWs = daemonViewRes.webSocket!;
      daemonViewWs.binaryType = "arraybuffer";
      daemonViewWs.accept();
      daemonWs.send(
        JSON.stringify({
          type: "rpc_response",
          ok: true,
          id: rpcReq.id,
          method: "browser.view",
          result: { ok: true },
        }),
      );

      // Relay sensitive takeover JPEG frame and keyboard input
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
      daemonViewWs.send(jpegBytes);
      ownerViewWs.send(JSON.stringify({ type: "text", text: "super-secret-takeover-password" }));

      // Disconnect machine -> machine.disconnected observed & health shows machine degraded
      daemonWs.close(1001, "synthetic disconnect");
      await expect
        .poll(
          async () => {
            const res = await app.request("/api/health/details", { headers: { cookie } }, bindings);
            const parsed = detailedHealthResponseSchema.parse(await res.json());
            return parsed.recent_events.some((e) => e.event === "machine.disconnected");
          },
          { timeout: 5_000 },
        )
        .toBe(true);
      const offlineDetails = detailedHealthResponseSchema.parse(
        await (await app.request("/api/health/details", { headers: { cookie } }, bindings)).json(),
      );
      expect(offlineDetails.checks.machine.status).toBe("degraded");

      // Trigger RPC while offline -> machine.rpc_failed observed & safe 503
      const offlineRpc = await app.request(
        `${origin}/api/settings/capabilities/machines/${node_id}/browser`,
        {
          method: "POST",
          headers: {
            origin,
            cookie,
            "content-type": "application/json",
            "x-correlation-id": "corr_mach_offline_01",
          },
          body: JSON.stringify({ action: "list" }),
        },
        bindings,
      );
      expect(offlineRpc.status).toBe(503);

      // Reconnect machine -> recovery observed
      const wsRes2 = await app.request(
        `${origin}${ws_path}`,
        { headers: { authorization: `Bearer ${token}`, upgrade: "websocket" } },
        bindings,
      );
      expect(wsRes2.status).toBe(101);
      const daemonWs2 = wsRes2.webSocket!;
      daemonWs2.accept();
      daemonWs2.send(
        JSON.stringify({
          type: "hello",
          hostname: "vps-obs",
          platform: "linux",
          nodeVersion: "v1.0.0",
          workspace: "/w",
          protocolVersion: 2,
          capabilities: ["stat", "browser"],
          autoUpdate: true,
        }),
      );

      await expect
        .poll(
          async () => {
            const res = await app.request("/api/health/details", { headers: { cookie } }, bindings);
            const parsed = detailedHealthResponseSchema.parse(await res.json());
            return parsed.recent_events.filter((e) => e.event === "machine.connected").length >= 2;
          },
          { timeout: 5_000 },
        )
        .toBe(true);
      const details = detailedHealthResponseSchema.parse(
        await (await app.request("/api/health/details", { headers: { cookie } }, bindings)).json(),
      );
      expect(details.checks.machine.status).toBe("ok");
      expect(details.checks.machine.online_count).toBe(1);
      expect(details.recent_events.some((e) => e.event === "machine.rpc_failed")).toBe(true);

      const allText = JSON.stringify({ logs, details });
      expect(allText).not.toContain(install.pairing_code);
      expect(allText).not.toContain(token);
      expect(allText).not.toContain("super-secret-takeover-password");
      expect(allText).not.toContain("255,216,170,187");

      daemonWs2.close();
    } finally {
      unsubscribe();
    }
  });
});
