import type { Api, Model } from "@earendil-works/pi-ai";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { machineNodeSchema, machinePairingSchema, modelConfigSchema } from "@shiguang/shared";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lookupPiModel } from "../src/agent/model-catalog";
import {
  ANTHROPIC_LIGHT_PROVIDER_ID,
  buildAnthropicThinkingParams,
  buildOpenAiReasoningEffort,
  createShiguangModels,
  OPENAI_LIGHT_PROVIDER_ID,
  resolveEffectiveThinkingLevel,
} from "../src/agent/pi-providers";
import { maxOutputTokensFor, maxTurnsFor, profileFor } from "../src/agent/profile";
import { buildCorePromptSection } from "../src/agent/prompts";
import {
  deleteMemoryFile,
  ensureSoulFile,
  getMemoryTree,
  INSTRUCTIONS_PATH,
  SOUL_PATH,
} from "../src/durable/repos/memory";
import { DEFAULT_INSTRUCTIONS_MD, DEFAULT_SOUL_MD } from "../src/durable/schema";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { MACHINE_BUNDLE_JS, MACHINE_BUNDLE_SHA256 } from "../src/generated/machine-bundle";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;

const login = async () => {
  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  return `${SESSION_COOKIE}=${token}`;
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("Settings redesign backend", () => {
  it("migrates legacy instructions/instructions.md to SOUL.md, hides from tree, and aliases routes", async () => {
    const cookie = await login();
    const hub = getHub(bindings);

    // 1. Fresh DB exposes crisp DEFAULT_SOUL_MD via /api/settings/soul and /instructions alias.
    const getSoulRes = await app.request("/api/settings/soul", { headers: { cookie } }, bindings);
    expect(getSoulRes.status).toBe(200);
    const soulFile = (await getSoulRes.json()) as {
      path: string;
      content_md: string;
      version: number;
    };
    expect(soulFile.path).toBe(SOUL_PATH);
    expect(soulFile.content_md).toContain("身份与气质");

    const aliasRes = await app.request(
      "/api/settings/instructions",
      { headers: { cookie } },
      bindings,
    );
    expect(aliasRes.status).toBe(200);
    const aliasFile = (await aliasRes.json()) as {
      path: string;
      content_md: string;
      version: number;
    };
    expect(aliasFile.path).toBe(SOUL_PATH);
    expect(aliasFile.version).toBe(soulFile.version);

    // 2. Hidden from memoryTree and protected from deletion.
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const tree = await getMemoryTree(db);
      const allPaths = tree.folders.flatMap((f) => f.files.map((x) => x.path));
      expect(allPaths).not.toContain(SOUL_PATH);
      expect(allPaths.some((p) => p.startsWith("instructions/"))).toBe(false);
      await expect(
        db.transaction((tx) => deleteMemoryFile(tx, SOUL_PATH, "user", null, Date.now(), 1)),
      ).rejects.toThrow("不能删除");
    });

    // 3. PUT /api/settings/soul supports optimistic concurrency (409) and /instructions writes SOUL.md.
    const updateRes = await app.request(
      "/api/settings/soul",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          content_md: "# SOUL\n偏爱极简直接的中文回复。",
          expected_version: soulFile.version,
        }),
      },
      bindings,
    );
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as { file: { version: number; path: string } };
    expect(updated.file.path).toBe(SOUL_PATH);
    expect(updated.file.version).toBe(soulFile.version + 1);

    const conflictRes = await app.request(
      "/api/settings/instructions",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ content_md: "# stale", expected_version: soulFile.version }),
      },
      bindings,
    );
    expect(conflictRes.status).toBe(409);

    // 4. Customized legacy instructions/instructions.md migrates verbatim when SOUL.md is absent.
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(`DELETE FROM memory_files WHERE path = ?`, SOUL_PATH);
      await db.run(
        `INSERT INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
         VALUES (?, 'instructions', '自定义准则', ?, 3, 'user', ?)`,
        INSTRUCTIONS_PATH,
        "# 自定义人格\n只用要点回答。",
        Date.now(),
      );
      const migrated = await ensureSoulFile(db, Date.now());
      expect(migrated.path).toBe(SOUL_PATH);
      expect(migrated.content_md).toContain("只用要点回答");
      expect(migrated.version).toBe(3);
      expect(
        await db.get(`SELECT path FROM memory_files WHERE path = ?`, INSTRUCTIONS_PATH),
      ).toBeUndefined();
    });

    // 5. Untouched system DEFAULT_INSTRUCTIONS_MD migrates to crisp DEFAULT_SOUL_MD.
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(`DELETE FROM memory_files WHERE path = ?`, SOUL_PATH);
      await db.run(
        `INSERT INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
         VALUES (?, 'instructions', '助手行为准则', ?, 1, 'system', ?)`,
        INSTRUCTIONS_PATH,
        DEFAULT_INSTRUCTIONS_MD,
        Date.now(),
      );
      const migrated = await ensureSoulFile(db, Date.now());
      expect(migrated.content_md).toBe(DEFAULT_SOUL_MD);
      expect(
        await db.get(`SELECT path FROM memory_files WHERE path = ?`, INSTRUCTIONS_PATH),
      ).toBeUndefined();
    });

    // 5b. Older system-seeded v1 instructions with outdated wording also migrate to DEFAULT_SOUL_MD.
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(`DELETE FROM memory_files WHERE path = ?`, SOUL_PATH);
      await db.run(
        `INSERT INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
         VALUES (?, 'instructions', '助手行为准则', ?, 1, 'system', ?)`,
        INSTRUCTIONS_PATH,
        "# 助手行为准则\n- 旧版本系统默认规则（Machine 是 Bot 自己的电脑）。",
        Date.now(),
      );
      const migrated = await ensureSoulFile(db, Date.now());
      expect(migrated.content_md).toBe(DEFAULT_SOUL_MD);
      expect(
        await db.get(`SELECT path FROM memory_files WHERE path = ?`, INSTRUCTIONS_PATH),
      ).toBeUndefined();
    });

    // 6. Core prompt injects SOUL.md section header while keeping Dreaming rules protecting SOUL.md.
    const core = buildCorePromptSection({
      bot: {
        name: "拾光",
        avatar_url: null,
        focus_areas: [],
        quiet_mode: true,
        briefing_time: "07:30",
        evening_briefing_time: "21:00",
        timezone: "Asia/Shanghai",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      instructions: "# SOUL\n克制温和",
      session: {
        id: "s1",
        kind: "dreaming",
        title: "Dreaming",
        status: "running",
        source: "dreaming_schedule",
      },
    });
    expect(core).toContain("## 人格与偏好（SOUL.md）");
    expect(core).toContain("SOUL.md");
  });

  it("persists thinking_level and wires Anthropic/OpenAI thinking payloads cleanly", async () => {
    const cookie = await login();
    const putRes = await app.request(
      "/api/settings/model",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "anthropic",
          api_key: "sk-ant-test-key-1234",
          model: "claude-sonnet-4-6",
          thinking_level: "high",
        }),
      },
      bindings,
    );
    expect(putRes.status).toBe(200);
    const saved = modelConfigSchema.parse(await putRes.json());
    expect(saved.thinking_level).toBe("high");

    const clearRes = await app.request(
      "/api/settings/model",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ thinking_level: null }),
      },
      bindings,
    );
    expect(clearRes.status).toBe(200);
    expect(modelConfigSchema.parse(await clearRes.json()).thinking_level).toBeNull();

    // Adaptive Claude model (claude-sonnet-4-6)
    const adaptiveModel = lookupPiModel("claude-sonnet-4-6", "anthropic")!;
    expect(resolveEffectiveThinkingLevel(adaptiveModel, "xhigh")).toBe("max");
    const adaptiveParams = buildAnthropicThinkingParams(adaptiveModel, "high", 4096);
    expect(adaptiveParams.thinkingEnabled).toBe(true);
    expect(adaptiveParams.thinking).toEqual({ type: "adaptive" });
    expect(adaptiveParams.outputConfig).toEqual({ effort: "high" });
    expect(buildAnthropicThinkingParams(adaptiveModel, "high", 1).thinkingEnabled).toBe(false);

    // Budget-based Claude model (claude-haiku-4-5)
    const budgetModel = lookupPiModel("claude-haiku-4-5", "anthropic")!;
    const budgetParams = buildAnthropicThinkingParams(budgetModel, "medium", 1024);
    expect(budgetParams.thinkingEnabled).toBe(true);
    expect(budgetParams.thinking).toEqual({ type: "enabled", budget_tokens: 8192 });
    expect(budgetParams.maxTokens).toBeGreaterThanOrEqual(8192 + 1024);

    // Unknown OpenAI-compatible model passes non-off level cleanly
    const unknownModel: Model<Api> = {
      id: "custom-relay-reasoner",
      name: "custom",
      api: "openai-completions",
      provider: "shiguang-openai",
      baseUrl: "https://relay.example.com/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    };
    expect(buildOpenAiReasoningEffort(unknownModel, "medium")).toBe("medium");
    expect(buildOpenAiReasoningEffort(unknownModel, "off")).toBeUndefined();
    expect(buildOpenAiReasoningEffort(unknownModel, "max")).toBe("high");

    // Verify real payload sent by Anthropic provider omits temperature when thinking is enabled.
    let anthropicBody: Record<string, unknown> | null = null;
    const aModels = createShiguangModels({
      ANTHROPIC_API_KEY: "sk-ant-test",
      LLM_MODEL: "claude-sonnet-4-6",
      LLM_THINKING_LEVEL: "high",
    });
    const aModel = aModels.getModel(ANTHROPIC_LIGHT_PROVIDER_ID, "claude-sonnet-4-6")!;
    const aStream = aModels.stream(
      aModel,
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      {
        apiKey: "sk-ant-test",
        temperature: 0.7,
        fetch: async (_url, init) => {
          anthropicBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: "msg_1",
              model: "claude-sonnet-4-6",
              stop_reason: "end_turn",
              content: [{ type: "text", text: "ok" }],
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    await aStream.result();
    expect(anthropicBody).not.toBeNull();
    expect(anthropicBody!["thinking"]).toEqual({ type: "adaptive" });
    expect(anthropicBody!["output_config"]).toEqual({ effort: "high" });
    expect("temperature" in anthropicBody!).toBe(false);

    // Verify real payload sent by OpenAI provider includes reasoning_effort.
    let openAiBody: Record<string, unknown> | null = null;
    const oModels = createShiguangModels({
      LLM_API_KEY: "sk-test",
      LLM_MODEL: "custom-relay-reasoner",
      LLM_THINKING_LEVEL: "medium",
    });
    const oModel = oModels.getModel(OPENAI_LIGHT_PROVIDER_ID, "custom-relay-reasoner")!;
    const oStream = oModels.stream(
      oModel,
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      {
        apiKey: "sk-test",
        fetch: async (_url, init) => {
          openAiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: "chat_1",
              model: "custom-relay-reasoner",
              choices: [{ finish_reason: "stop", message: { content: "ok" } }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    await oStream.result();
    expect(openAiBody).not.toBeNull();
    expect(openAiBody!["reasoning_effort"]).toBe("medium");

    // Profile derives step/output budgets from thinking_level.
    const lowProfile = profileFor({ kind: "channel_root", thinkingLevel: "off" });
    const highProfile = profileFor({ kind: "channel_root", thinkingLevel: "high" });
    expect(maxTurnsFor(highProfile, "high")).toBeGreaterThan(maxTurnsFor(lowProfile, "off"));
    expect(maxOutputTokensFor(highProfile, "high")).toBeGreaterThan(
      maxOutputTokensFor(lowProfile, "off"),
    );
  });

  it("enforces single-primary atomic demotion for machine roles and serves public installer endpoints", async () => {
    const cookie = await login();

    // Register first device as primary -> autonomous & default
    const reg1Res = await app.request(
      "/api/settings/capabilities/machines",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "VPS-1", role: "primary" }),
      },
      bindings,
    );
    expect(reg1Res.status).toBe(201);
    const pair1 = machinePairingSchema.parse(await reg1Res.json());
    expect(pair1.node.role).toBe("primary");
    expect(pair1.node.trust_mode).toBe("autonomous");
    expect(pair1.node.is_default).toBe(true);
    expect(pair1.install_sh_path).toBe("/api/machine/install.sh");
    expect(pair1.install_ps1_path).toBe("/api/machine/install.ps1");
    expect(pair1.bundle_sha256).toBe(MACHINE_BUNDLE_SHA256);

    // Register second device as companion -> confirm_high_risk
    const reg2Res = await app.request(
      "/api/settings/capabilities/machines",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "Laptop" }),
      },
      bindings,
    );
    expect(reg2Res.status).toBe(201);
    const pair2 = machinePairingSchema.parse(await reg2Res.json());
    expect(pair2.node.role).toBe("companion");
    expect(pair2.node.trust_mode).toBe("confirm_high_risk");

    // Promote Laptop to primary -> VPS-1 demoted atomically to companion, Laptop becomes default
    const patchRes = await app.request(
      `/api/settings/capabilities/machines/${pair2.node.id}`,
      {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ role: "primary" }),
      },
      bindings,
    );
    expect(patchRes.status).toBe(200);
    const promoted = machineNodeSchema.parse(await patchRes.json());
    expect(promoted.role).toBe("primary");
    expect(promoted.trust_mode).toBe("autonomous");
    expect(promoted.is_default).toBe(true);

    const listRes = await app.request(
      "/api/settings/capabilities/machines",
      { headers: { cookie } },
      bindings,
    );
    const { items } = (await listRes.json()) as {
      items: Array<{ id: string; role: string; is_default?: boolean }>;
    };
    const vps1 = items.find((i) => i.id === pair1.node.id)!;
    expect(vps1.role).toBe("companion");
    expect(vps1.is_default).toBe(false);

    // Public installer endpoints work WITHOUT cookie and return exact headers/SHA-256.
    const bundleRes = await app.request(
      "http://127.0.0.1:8787/api/machine/bundle.mjs",
      {},
      bindings,
    );
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("content-type")).toContain("application/javascript");
    expect(bundleRes.headers.get("x-content-sha256")).toBe(MACHINE_BUNDLE_SHA256);
    expect(bundleRes.headers.get("cache-control")).toBe("no-store");
    expect(await bundleRes.text()).toBe(MACHINE_BUNDLE_JS);

    const shRes = await app.request(
      "https://shiguang.example.com/api/machine/install.sh",
      {},
      bindings,
    );
    expect(shRes.status).toBe(200);
    expect(shRes.headers.get("content-type")).toContain("text/x-sh");
    expect(shRes.headers.get("cache-control")).toBe("no-store");
    const shText = await shRes.text();
    expect(shText).toContain("https://shiguang.example.com/api/machine/bundle.mjs");
    expect(shText).toContain(MACHINE_BUNDLE_SHA256);

    const ps1Res = await app.request(
      "https://shiguang.example.com/api/machine/install.ps1",
      {},
      bindings,
    );
    expect(ps1Res.status).toBe(200);
    expect(ps1Res.headers.get("content-type")).toContain("text/plain");
    expect(ps1Res.headers.get("cache-control")).toBe("no-store");
    const ps1Text = await ps1Res.text();
    expect(ps1Text).toContain("https://shiguang.example.com/api/machine/bundle.mjs");
    expect(ps1Text).toContain(MACHINE_BUNDLE_SHA256);

    // Authenticated routes remain strictly protected.
    const unauthRes = await app.request("/api/settings/overview", {}, bindings);
    expect(unauthRes.status).toBe(401);
  });
});
