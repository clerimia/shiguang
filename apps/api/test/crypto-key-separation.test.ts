import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMcpServerRow } from "../src/durable/repos/capabilities";
import { getConfigRow } from "../src/durable/repos/settings";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import {
  decryptMcpAuthHeader,
  encryptMcpAuthHeader,
  resolveFeishuConfig,
  resolveSearchConfig,
  verifyMomentCaptureToken,
} from "../src/services/connector-config";
import { resolveRuntimeModel } from "../src/services/model-runtime";

const baseBindings = env as unknown as Env;

const envWith = (overrides: Partial<Env> = {}): Env => ({
  ...baseBindings,
  APP_ENV: "production",
  ...overrides,
});

const login = async (bindings: Env, passcode = bindings.APP_PASSCODE!): Promise<string> => {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode }),
    },
    bindings,
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

const api = (
  bindings: Env,
  cookie: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
) =>
  app.request(
    path,
    {
      method: options.method ?? "GET",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    },
    bindings,
  );

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("Ticket #27: Data encryption key separation from SESSION_SECRET and APP_PASSCODE", () => {
  it("keeps saved model, search, Feishu, MCP, and capture credentials working after passcode/session change and session revocation", async () => {
    const cookie1 = await login(baseBindings);

    // 1. Save model config
    expect(
      (
        await api(baseBindings, cookie1, "/api/settings/model", {
          method: "PUT",
          body: {
            provider: "openai",
            api_key: "sk-model-secret-4567",
            model: "gpt-4o",
          },
        })
      ).status,
    ).toBe(200);

    // 2. Save search config
    expect(
      (
        await api(baseBindings, cookie1, "/api/settings/capabilities/search", {
          method: "PUT",
          body: { enabled: true, api_key: "tvly-search-secret-8901" },
        })
      ).status,
    ).toBe(200);

    // 3. Save Feishu config
    expect(
      (
        await api(baseBindings, cookie1, "/api/settings/capabilities/feishu", {
          method: "PUT",
          body: {
            enabled: true,
            app_id: "cli_feishu_1",
            app_secret: "sec-feishu-2345",
            verification_token: "verify-tok-6789",
            encrypt_key: "enc-feishu-abcd",
            allowed_open_id: "ou_owner_1",
          },
        })
      ).status,
    ).toBe(200);

    // 4. Save MCP server with encrypted auth header
    const mcpRes = await api(baseBindings, cookie1, "/api/settings/capabilities/mcp", {
      method: "POST",
      body: {
        name: "Private MCP",
        url: "https://mcp.example.test/rpc",
        transport: "streamable_http",
        enabled: true,
        require_approval: true,
        auth_header: "Bearer mcp-secret-token-9999",
      },
    });
    expect(mcpRes.status).toBe(201);
    const mcp = await mcpRes.json<{ id: string }>();

    // 5. Rotate moment capture token
    const capRes = await api(baseBindings, cookie1, "/api/settings/moment-capture/rotate", {
      method: "POST",
    });
    expect(capRes.status).toBe(200);
    const { token: captureToken } = await capRes.json<{ token: string }>();

    // Verify stored ciphertexts in DO SQLite carry v2:k1: envelope and no plaintext
    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const modelRow = await getConfigRow(db, "model_config");
      const searchRow = await getConfigRow(db, "search_config");
      const feishuRow = await getConfigRow(db, "feishu_config");
      const captureRow = await getConfigRow(db, "moment_capture_config");
      const mcpRow = await getMcpServerRow(db, mcp.id);

      expect(JSON.parse(modelRow!.value_json).api_key_enc).toMatch(/^v2:k1:/);
      expect(JSON.parse(searchRow!.value_json).api_key_enc).toMatch(/^v2:k1:/);
      const feishuStored = JSON.parse(feishuRow!.value_json);
      expect(feishuStored.app_secret_enc).toMatch(/^v2:k1:/);
      expect(feishuStored.verification_token_enc).toMatch(/^v2:k1:/);
      expect(feishuStored.encrypt_key_enc).toMatch(/^v2:k1:/);
      expect(JSON.parse(captureRow!.value_json).token_enc).toMatch(/^v2:k1:/);
      expect(mcpRow!.auth_header_enc).toMatch(/^v2:k1:/);
    });

    // Revoke all sessions, then rotate APP_PASSCODE and SESSION_SECRET while keeping DATA_ENCRYPTION_KEY
    expect((await api(baseBindings, cookie1, "/api/auth/logout", { method: "POST" })).status).toBe(
      200,
    );

    const rotatedAuthEnv = envWith({
      APP_PASSCODE: "passcode-beta-new",
      SESSION_SECRET: "session-secret-beta-9876543210fedcba",
    });

    // Old cookie & old passcode are rejected
    expect((await api(rotatedAuthEnv, cookie1, "/api/settings/model")).status).toBe(401);
    const badLogin = await app.request(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ passcode: baseBindings.APP_PASSCODE }),
      },
      rotatedAuthEnv,
    );
    expect(badLogin.status).toBe(401);

    const cookie2 = await login(rotatedAuthEnv, "passcode-beta-new");

    // All 5 saved credentials still work via HTTP and inside DO under rotated APP_PASSCODE & SESSION_SECRET!
    const modelView = await (
      await api(rotatedAuthEnv, cookie2, "/api/settings/model")
    ).json<{
      configured: boolean;
      source: string;
      masked_key: string | null;
    }>();
    expect(modelView).toMatchObject({
      configured: true,
      source: "ui",
      masked_key: "sk-...4567",
    });

    const capView = await (
      await api(rotatedAuthEnv, cookie2, "/api/settings/capabilities")
    ).json<{
      search: { configured: boolean; source: string; masked_key: string | null; error?: string };
      feishu: {
        configured: boolean;
        source: string;
        masked_app_secret: string | null;
        error?: string;
      };
      mcp_servers: Array<{ id: string; has_auth_header: boolean }>;
    }>();
    expect(capView.search).toMatchObject({
      configured: true,
      source: "ui",
      masked_key: "...8901",
    });
    expect(capView.feishu).toMatchObject({
      configured: true,
      source: "ui",
      masked_app_secret: "...2345",
    });
    expect(capView.mcp_servers[0]).toMatchObject({ id: mcp.id, has_auth_header: true });

    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      expect((await resolveRuntimeModel(db, rotatedAuthEnv)).apiKey).toBe("sk-model-secret-4567");
      expect((await resolveSearchConfig(db, rotatedAuthEnv)).apiKey).toBe(
        "tvly-search-secret-8901",
      );
      expect((await resolveFeishuConfig(db, rotatedAuthEnv)).secrets).toMatchObject({
        appSecret: "sec-feishu-2345",
        verificationToken: "verify-tok-6789",
        encryptKey: "enc-feishu-abcd",
      });
      const mcpRow = await getMcpServerRow(db, mcp.id);
      expect(await decryptMcpAuthHeader(rotatedAuthEnv, mcpRow!.auth_header_enc)).toBe(
        "Bearer mcp-secret-token-9999",
      );
      expect(await verifyMomentCaptureToken(db, rotatedAuthEnv, captureToken)).toBe(true);
    });

    // Feishu webhook & capture webhook both work under rotatedAuthEnv
    const enc = new TextEncoder();
    const keyDigest = await crypto.subtle.digest("SHA-256", enc.encode("enc-feishu-abcd"));
    const aesKey = await crypto.subtle.importKey("raw", keyDigest, { name: "AES-CBC" }, false, [
      "encrypt",
    ]);
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const plaintext = enc.encode(
      JSON.stringify({
        type: "url_verification",
        token: "verify-tok-6789",
        challenge: "chal-ok",
      }),
    );
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-CBC", iv }, aesKey, plaintext),
    );
    const combined = new Uint8Array(iv.length + cipher.length);
    combined.set(iv, 0);
    combined.set(cipher, iv.length);
    const encrypt = btoa(String.fromCharCode(...combined));
    const challengeBody = JSON.stringify({ encrypt });
    const ts = "1700000000";
    const nonce = "nonce-rot-1";
    const sigDigest = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`${ts}${nonce}enc-feishu-abcd${challengeBody}`),
      ),
    );
    const sig = [...sigDigest].map((b) => b.toString(16).padStart(2, "0")).join("");
    const feishuChallenge = await app.request(
      "/api/channels/feishu/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": ts,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": sig,
        },
        body: challengeBody,
      },
      rotatedAuthEnv,
    );
    expect(feishuChallenge.status).toBe(200);
    expect(await feishuChallenge.json()).toEqual({ challenge: "chal-ok" });

    const captureRes = await app.request(
      "/api/moments/capture",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${captureToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ content: "captured after secret rotation" }),
      },
      rotatedAuthEnv,
    );
    expect(captureRes.status).toBe(201);
  });

  it("explicitly errors in production when DATA_ENCRYPTION_KEY is missing without falling back to SESSION_SECRET", async () => {
    const cookie = await login(baseBindings);
    expect(
      (
        await api(baseBindings, cookie, "/api/settings/capabilities/search", {
          method: "PUT",
          body: { enabled: true, api_key: "tvly-prod-secret" },
        })
      ).status,
    ).toBe(200);

    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);

      for (const appEnv of ["production", undefined] as const) {
        const noDekEnv = envWith({ APP_ENV: appEnv, DATA_ENCRYPTION_KEY: undefined });

        await expect(
          resolveRuntimeModel(db, noDekEnv, { provider: "openai", api_key: "sk-new" }, true),
        ).rejects.toMatchObject({ status: 500, code: "CONFIG_ERROR" });

        await expect(resolveSearchConfig(db, noDekEnv)).rejects.toMatchObject({
          status: 500,
          code: "CONFIG_ERROR",
        });

        await expect(encryptMcpAuthHeader(noDekEnv, "Bearer abc")).rejects.toMatchObject({
          status: 500,
          code: "CONFIG_ERROR",
        });
      }
    });
  });

  it("fails closed on wrong DATA_ENCRYPTION_KEY or corrupt ciphertext without overwriting, clearing, or masking with env defaults", async () => {
    const cookie = await login(baseBindings);

    expect(
      (
        await api(baseBindings, cookie, "/api/settings/model", {
          method: "PUT",
          body: { provider: "openai", api_key: "sk-ui-original-1111", model: "gpt-4o" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(baseBindings, cookie, "/api/settings/capabilities/search", {
          method: "PUT",
          body: { enabled: true, api_key: "tvly-ui-original-2222" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(baseBindings, cookie, "/api/settings/capabilities/feishu", {
          method: "PUT",
          body: {
            enabled: true,
            app_id: "cli_1",
            app_secret: "sec-ui-original-3333",
            verification_token: "vt-ui-original-4444",
          },
        })
      ).status,
    ).toBe(200);
    const mcpCreated = await (
      await api(baseBindings, cookie, "/api/settings/capabilities/mcp", {
        method: "POST",
        body: {
          name: "Guarded MCP",
          url: "https://mcp.example.test/guarded",
          transport: "streamable_http",
          enabled: true,
          require_approval: true,
          auth_header: "Bearer mcp-ui-5555",
        },
      })
    ).json<{ id: string }>();
    const { token: captureToken } = await (
      await api(baseBindings, cookie, "/api/settings/moment-capture/rotate", { method: "POST" })
    ).json<{ token: string }>();

    const wrongKeyEnv = envWith({
      DATA_ENCRYPTION_KEY: "wrong-key-must-fail-closed-012345",
      LLM_API_KEY: "sk-env-should-not-mask",
      TAVILY_API_KEY: "tvly-env-should-not-mask",
      FEISHU_APP_SECRET: "sec-env-should-not-mask",
    });

    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);

      // Model fails closed & does NOT mask with LLM_API_KEY
      const modelWrong = await resolveRuntimeModel(db, wrongKeyEnv);
      expect(modelWrong.apiKey).toBeUndefined();
      expect(modelWrong.view).toMatchObject({
        configured: false,
        availability: "blocked",
        reason: "auth_failed",
        source: "ui",
        masked_key: null,
      });

      // Search & Feishu fail closed with SECRET_DECRYPT_FAILED & do NOT mask with env defaults
      const searchWrong = await resolveSearchConfig(db, wrongKeyEnv);
      expect(searchWrong.apiKey).toBeUndefined();
      expect(searchWrong.view).toMatchObject({
        configured: false,
        source: "ui",
        masked_key: null,
        error: "SECRET_DECRYPT_FAILED",
      });

      const feishuWrong = await resolveFeishuConfig(db, wrongKeyEnv);
      expect(feishuWrong.secrets.appSecret).toBeUndefined();
      expect(feishuWrong.view).toMatchObject({
        configured: false,
        source: "ui",
        masked_app_secret: null,
        error: "SECRET_DECRYPT_FAILED",
      });

      // Partial update without api_key must NOT overwrite or clear stored ciphertext
      await resolveSearchConfig(db, wrongKeyEnv, { enabled: false }, true);
      await resolveRuntimeModel(db, wrongKeyEnv, { model: "gpt-4.1" }, true);

      // MCP decrypt fails closed instead of returning null
      const mcpRow = await getMcpServerRow(db, mcpCreated.id);
      await expect(
        decryptMcpAuthHeader(wrongKeyEnv, mcpRow!.auth_header_enc),
      ).rejects.toMatchObject({
        status: 409,
        code: "SECRET_DECRYPT_FAILED",
      });

      // Capture token verification fails closed without clearing token_enc
      expect(await verifyMomentCaptureToken(db, wrongKeyEnv, captureToken)).toBe(false);

      // Restoring valid key recovers everything intact!
      const searchRecovered = await resolveSearchConfig(db, baseBindings, { enabled: true }, true);
      expect(searchRecovered.apiKey).toBe("tvly-ui-original-2222");
      expect(searchRecovered.view).toMatchObject({
        configured: true,
        source: "ui",
        masked_key: "...2222",
      });

      const modelRecovered = await resolveRuntimeModel(db, baseBindings);
      expect(modelRecovered.apiKey).toBe("sk-ui-original-1111");
      expect(modelRecovered.view).toMatchObject({
        configured: true,
        source: "ui",
        masked_key: "sk-...1111",
        model: "gpt-4.1",
      });

      expect(await verifyMomentCaptureToken(db, baseBindings, captureToken)).toBe(true);
    });
  });
});
