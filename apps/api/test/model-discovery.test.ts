import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelConfigSchema, modelDiscoverResponseSchema } from "@shiguang/shared";
import { resolveModelRef } from "../src/agent/pi-providers";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { discoverModels } from "../src/services/model-discovery";
import { resolveRuntimeModel } from "../src/services/runtime-config";

const bindings = env as unknown as Env;

const login = async (): Promise<string> => {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: bindings.APP_PASSCODE }),
    },
    bindings,
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

beforeEach(async () => {
  await reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Model discovery, same-origin guard, and per-tier tier_models", () => {
  it("discovers OpenAI-compatible models, filters non-chat IDs, preserves custom IDs, and enriches pi-ai metadata", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "text-embedding-3-small" },
              { id: "whisper-1" },
              { id: "dall-e-3" },
              { id: "claude-sonnet-5-5" },
              { id: "my-relay/custom-chat-v1", name: "My Custom Chat" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const hub = getHub(bindings);
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const result = await discoverModels(db, bindings, {
        provider: "openai_compatible",
        base_url: "https://relay.example.test/v1",
        api_key: "sk-relay-test-1234",
      });

      expect(fetchMock).toHaveBeenCalledWith(
        "https://relay.example.test/v1/models",
        expect.objectContaining({
          method: "GET",
          redirect: "manual",
          headers: expect.objectContaining({
            authorization: "Bearer sk-relay-test-1234",
          }),
        }),
      );
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, source: "endpoint" });

      const ids = result.models.map((m) => m.id);
      expect(ids).not.toContain("text-embedding-3-small");
      expect(ids).not.toContain("whisper-1");
      expect(ids).not.toContain("dall-e-3");
      expect(ids).toContain("claude-sonnet-5-5");
      expect(ids).toContain("my-relay/custom-chat-v1");

      const sonnet = result.models.find((m) => m.id === "claude-sonnet-5-5")!;
      expect(sonnet.catalog_match).toBe(true);
      expect(sonnet.recommended_tier).toBe("balanced");
      expect(sonnet.capabilities).not.toBeNull();
      expect(sonnet.capabilities!.context_window).toBeGreaterThan(0);

      const custom = result.models.find((m) => m.id === "my-relay/custom-chat-v1")!;
      expect(custom.catalog_match).toBe(false);
      expect(custom.name).toBe("My Custom Chat");
      expect(custom.capabilities).toBeNull();
    });
  });

  it("uses Anthropic headers and avoids double /v1 when base_url already ends with /v1", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            data: [{ id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const hub = getHub(bindings);
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);

      await discoverModels(db, bindings, {
        provider: "anthropic",
        base_url: "https://api.anthropic.com",
        api_key: "sk-ant-test-1234",
      });
      await discoverModels(db, bindings, {
        provider: "anthropic",
        base_url: "https://proxy.example.test/v1",
        api_key: "sk-ant-proxy-1234",
      });

      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/models");
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
        "x-api-key": "sk-ant-test-1234",
        "anthropic-version": "2023-06-01",
      });
      expect(fetchMock.mock.calls[1]?.[0]).toBe("https://proxy.example.test/v1/models");
    });
  });

  it("blocks cross-origin key reuse and rejects redirects without leaking saved key", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(
        async () =>
          new Response(null, { status: 302, headers: { location: "https://evil.example.test" } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const hub = getHub(bindings);
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);

      await resolveRuntimeModel(
        db,
        bindings,
        {
          provider: "openai_compatible",
          base_url: "https://origin-a.example.test/v1",
          api_key: "sk-secret-origin-a",
          model: "claude-sonnet-5-5",
        },
        true,
      );

      // Different origin without supplying api_key MUST NOT call fetch or leak key.
      const blocked = await discoverModels(db, bindings, {
        provider: "openai_compatible",
        base_url: "https://origin-b.example.test/v1",
      });
      expect(blocked.ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      // Same origin returning 302 redirect MUST be rejected.
      const redirected = await discoverModels(db, bindings, {
        provider: "openai_compatible",
        base_url: "https://origin-a.example.test/v1",
      });
      expect(redirected.ok).toBe(false);
      expect(redirected.error).toContain("重定向");
      expect(fetchMock).toHaveBeenCalledOnce();
    });
  });

  it("falls back to pi-ai catalog when an official endpoint returns 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockImplementation(async () => new Response("Not Found", { status: 404 })),
    );

    const hub = getHub(bindings);
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const res = await discoverModels(db, bindings, {
        provider: "anthropic",
        base_url: "https://api.anthropic.com",
        api_key: "sk-ant-test-1234",
      });
      expect(res.ok).toBe(true);
      expect(res.source).toBe("catalog");
      expect(res.models.length).toBeGreaterThan(0);
      expect(res.models.every((m) => m.catalog_match)).toBe(true);
    });
  });

  it("persists per-tier tier_models, exposes active_capabilities, and clears overrides on empty string or provider switch", async () => {
    const cookie = await login();
    const putRes = await app.request(
      "/api/settings/model",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "anthropic",
          api_key: "sk-ant-tier-test-1234",
          model: "claude-sonnet-5-5",
          tier_models: {
            fast: "claude-haiku-4-5",
            deep: "claude-opus-5",
          },
        }),
      },
      bindings,
    );
    expect(putRes.status).toBe(200);
    const saved = modelConfigSchema.parse(await putRes.json());
    expect(saved.tier_models).toEqual({
      fast: "claude-haiku-4-5",
      balanced: "",
      deep: "claude-opus-5",
    });
    expect(saved.active_capabilities).not.toBeNull();
    expect(saved.active_capabilities!.context_window).toBeGreaterThan(0);

    const hub = getHub(bindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const { modelEnv } = await resolveRuntimeModel(db, bindings);
      expect(resolveModelRef(modelEnv, "fast").modelId).toBe("claude-haiku-4-5");
      expect(resolveModelRef(modelEnv, "balanced").modelId).toBe("claude-sonnet-5-5");
      expect(resolveModelRef(modelEnv, "deep").modelId).toBe("claude-opus-5");

      // Clearing fast falls back to default model.
      const cleared = await resolveRuntimeModel(db, bindings, { tier_models: { fast: "" } }, true);
      expect(cleared.view.tier_models.fast).toBe("");
      expect(resolveModelRef(cleared.modelEnv, "fast").modelId).toBe("claude-sonnet-5-5");

      // Switching provider family clears stored tier_models.
      const switched = await resolveRuntimeModel(
        db,
        bindings,
        { provider: "openai", api_key: "sk-openai-123456" },
        true,
      );
      expect(switched.view.tier_models).toEqual({ fast: "", balanced: "", deep: "" });
    });
  });

  it("filters relay video/image/audio/rerank non-chat models (e.g. MiniMax-Hailuo) and sorts catalog matches first", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              data: [
                { id: "minimax-code/MiniMax-Hailuo-2.3" },
                { id: "sora-2" },
                { id: "veo-3" },
                { id: "kling-v2" },
                { id: "runway-gen4" },
                { id: "seedance-1" },
                { id: "flux-1-pro" },
                { id: "imagen-3" },
                { id: "midjourney-v7" },
                { id: "ideogram-v3" },
                { id: "stable-diffusion-xl" },
                { id: "sdxl-turbo" },
                { id: "speech-02-hd" },
                { id: "music-01" },
                { id: "bge-m3" },
                { id: "rerank-3" },
                { id: "zzz-custom/chat-model" },
                { id: "claude-haiku-4-5" },
                { id: "minimax-code/MiniMax-M2.5" },
                { id: "gpt-5-mini" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const hub = getHub(bindings);
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const result = await discoverModels(db, bindings, {
        provider: "openai_compatible",
        base_url: "https://llm.clerimia.top/v1",
        api_key: "sk-relay-test-5678",
      });

      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(true);
      const ids = result.models.map((m) => m.id);
      for (const excluded of [
        "minimax-code/MiniMax-Hailuo-2.3",
        "sora-2",
        "veo-3",
        "kling-v2",
        "runway-gen4",
        "seedance-1",
        "flux-1-pro",
        "imagen-3",
        "midjourney-v7",
        "ideogram-v3",
        "stable-diffusion-xl",
        "sdxl-turbo",
        "speech-02-hd",
        "music-01",
        "bge-m3",
        "rerank-3",
      ]) {
        expect(ids).not.toContain(excluded);
      }

      expect(ids).toContain("claude-haiku-4-5");
      expect(ids).toContain("gpt-5-mini");
      expect(ids).toContain("minimax-code/MiniMax-M2.5");
      expect(ids).toContain("zzz-custom/chat-model");

      // Catalog matches MUST sort ahead of non-catalog custom IDs.
      const customIdx = ids.indexOf("zzz-custom/chat-model");
      const lastCatalogIdx = result.models.reduce(
        (max, m, idx) => (m.catalog_match ? idx : max),
        -1,
      );
      expect(lastCatalogIdx).toBeLessThan(customIdx);
    });
  });

  it("exposes POST /api/settings/model/discover over HTTP", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(
        async () =>
          new Response(JSON.stringify({ data: [{ id: "gpt-5-mini" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const cookie = await login();
    const res = await app.request(
      "/api/settings/model/discover",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openai",
          base_url: "https://api.openai.com/v1",
          api_key: "sk-openai-test-1234",
        }),
      },
      bindings,
    );
    expect(res.status).toBe(200);
    const parsed = modelDiscoverResponseSchema.parse(await res.json());
    expect(parsed.error).toBeUndefined();
    expect(parsed).toMatchObject({ ok: true, source: "endpoint" });
    expect(parsed.models.some((m) => m.id === "gpt-5-mini")).toBe(true);
  });
});
