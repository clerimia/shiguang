import type { Api, Model } from "@earendil-works/pi-ai";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  machineInstallationSchema,
  machineNodeSchema,
  machinePairingSchema,
  modelConfigSchema,
  settingsOverviewSchema,
} from "@shiguang/shared";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lookupPiModel } from "../src/lib/model-catalog";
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
  SOUL_PATH,
} from "../src/durable/repos/memory";
import { DEFAULT_SOUL_MD, initializeSchema, seedDatabase } from "../src/durable/schema";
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
  it("seeds and protects SOUL.md and preserves edits across repeated initialization", async () => {
    const cookie = await login();
    const hub = getHub(bindings);

    const getSoulRes = await app.request("/api/settings/soul", { headers: { cookie } }, bindings);
    expect(getSoulRes.status).toBe(200);
    const soulFile = (await getSoulRes.json()) as {
      path: string;
      content_md: string;
      version: number;
    };
    expect(soulFile.path).toBe(SOUL_PATH);
    expect(soulFile.content_md).toBe(DEFAULT_SOUL_MD);
    expect(soulFile.version).toBe(1);

    // Hidden from memoryTree and protected from deletion.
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

    // A stale write must leave the saved version intact.
    const updateRes = await app.request(
      "/api/settings/soul",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          content_md: DEFAULT_SOUL_MD.replace(
            "## 相处方式",
            "## 相处方式\n\n偏爱极简直接的中文回复。",
          ),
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
      "/api/settings/soul",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ content_md: DEFAULT_SOUL_MD, expected_version: soulFile.version }),
      },
      bindings,
    );
    expect(conflictRes.status).toBe(409);

    const reloaded = await app.request("/api/settings/soul", { headers: { cookie } }, bindings);
    expect(reloaded.status).toBe(200);
    expect(await reloaded.json()).toMatchObject({ path: SOUL_PATH, version: updated.file.version });

    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await initializeSchema(db);
      await seedDatabase(db, Date.now() + 60_000);
      const saved = await ensureSoulFile(db, Date.now());
      expect(saved.path).toBe(SOUL_PATH);
      expect(saved.version).toBe(updated.file.version);
      expect(saved.content_md).toContain("偏爱极简直接的中文回复。");
      expect(
        await db.all(`SELECT title, content FROM memory_fts WHERE path = ?`, SOUL_PATH),
      ).toEqual([{ title: saved.title, content: saved.content_md }]);
    });
  });

  it("injects the SOUL.md section into the Dreaming prompt", () => {
    const core = buildCorePromptSection({
      bot: {
        name: "拾光",
        avatar_url: null,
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
    expect(core).not.toContain("安静偏好");
    expect(core).not.toContain("默认保持安静");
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

    const register = async (role: "primary" | "server", hostname: string) => {
      const res = await app.request(
        "/api/settings/capabilities/machines/installations",
        {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ role }),
        },
        bindings,
      );
      const { pairing_code } = machineInstallationSchema.parse(await res.json());
      const paired = await app.request(
        "/api/machine/pair",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pairing_code, hostname }),
        },
        bindings,
      );
      expect(paired.status).toBe(200);
      const { node_id } = (await paired.json()) as { node_id: string };
      const reissue = await app.request(
        `/api/settings/capabilities/machines/${node_id}/pairing`,
        { method: "POST", headers: { cookie } },
        bindings,
      );
      return machinePairingSchema.parse(await reissue.json());
    };
    const pair1 = await register("primary", "VPS-1");
    expect(pair1.node.role).toBe("primary");
    expect(pair1.node.trust_mode).toBe("autonomous");
    expect(pair1.node.is_default).toBe(true);
    expect(pair1.install_sh_path).toBe("/api/machine/install.sh");
    expect(pair1.install_ps1_path).toBe("/api/machine/install.ps1");
    expect(pair1.bundle_sha256).toBe(MACHINE_BUNDLE_SHA256);

    const pair2 = await register("server", "VPS-2");
    expect(pair2.node.role).toBe("server");
    expect(pair2.node.trust_mode).toBe("confirm_high_risk");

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
    expect(vps1).toMatchObject({ role: "server", trust_mode: "confirm_high_risk" });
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

  it("aggregates settings overview via real HTTP route with secret redaction, primary machine selection, profile tiers, and zero writes", async () => {
    const cookie = await login();
    const request = (path: string, init: RequestInit = {}) =>
      app.request(
        path,
        {
          ...init,
          headers: {
            cookie,
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(init.headers ?? {}),
          },
        },
        bindings,
      );

    expect(
      (
        await request("/api/settings/general", {
          method: "PUT",
          body: JSON.stringify({
            owner_display_name: "拾光测试员",
            bot_name: "阿光",
            briefing_time: "07:45",
            evening_briefing_time: "21:15",
            timezone: "Asia/Shanghai",
            font_scale: "large",
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await request("/api/settings/capabilities/search", {
          method: "PUT",
          body: JSON.stringify({
            api_key: "tvly-overview-secret-key",
            enabled: true,
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await request("/api/settings/capabilities/feishu", {
          method: "PUT",
          body: JSON.stringify({
            enabled: true,
            app_id: "cli_overview",
            app_secret: "fs-overview-app-secret",
            verification_token: "fs-overview-verify-token",
            encrypt_key: "fs-overview-encrypt-key",
            allowed_open_id: "ou_overview",
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await request("/api/settings/capabilities/mcp", {
          method: "POST",
          body: JSON.stringify({
            name: "Overview MCP",
            url: "https://mcp.example.com/rpc",
            transport: "streamable_http",
            enabled: true,
            require_approval: true,
            auth_header: "Bearer sk-mcp-overview-secret",
          }),
        })
      ).status,
    ).toBe(201);

    await runInDurableObject(getHub(bindings), async (instance, state) => {
      await instance.saveProfileSettings({ model_tier: "deep", cost_tier: "standard" });
      const sql = state.storage.sql;
      const now = Date.parse("2027-01-02T10:00:00.000Z");
      sql.exec(
        `INSERT INTO machine_nodes
          (id, name, role, token_hash, enabled, status, created_at, updated_at)
         VALUES
          ('node_sec', 'secondary-box', 'server', 'hash_sec', 1, 'offline', ?, ?),
          ('node_pri', 'primary-box', 'primary', 'hash_pri', 1, 'offline', ?, ?)`,
        now,
        now,
        now,
        now,
      );
    });

    const res = await request("/api/settings/overview");
    expect(res.status).toBe(200);
    const raw = await res.text();
    for (const secret of [
      "sk-mcp-overview-secret",
      "tvly-overview-secret-key",
      "fs-overview-app-secret",
      "fs-overview-verify-token",
      "fs-overview-encrypt-key",
      "hash_pri",
      "hash_sec",
    ]) {
      expect(raw).not.toContain(secret);
    }

    const overview = settingsOverviewSchema.parse(JSON.parse(raw));
    expect(overview.account).toEqual({ auth_mode: "passcode", session_version: 1 });
    expect(overview.model.profile).toEqual({ model_tier: "deep", cost_tier: "standard" });
    expect(overview.capabilities.mcp_servers).toHaveLength(1);
    expect(overview.capabilities.mcp_servers[0]?.has_auth_header).toBe(true);
    expect(overview.capabilities.machines).toHaveLength(2);
    expect(overview.capabilities.machine?.id).toBe("node_pri");
    expect(overview.general).toMatchObject({
      owner_display_name: "拾光测试员",
      bot_name: "阿光",
      briefing_time: "07:45",
      evening_briefing_time: "21:15",
      timezone: "Asia/Shanghai",
      font_scale: "large",
    });

    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const sql = state.storage.sql;
      const totalChanges = () => Number(sql.exec("SELECT total_changes() AS c").one().c);
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-02T10:00:00.000Z"));
      try {
        const before = totalChanges();
        const general = await instance.getGeneralSettings();
        const capabilities = await instance.getCapabilitiesConfig();
        const modelConfig = await instance.getModelConfig();
        const usage = await instance.settingsUsage();
        const profile = await instance.readProfileSettings();
        const full = await instance.getSettingsOverview();
        expect(totalChanges() - before).toBe(0);
        expect(full.general).toEqual(general);
        expect(full.capabilities).toEqual(capabilities);
        expect(full.model.config).toEqual(modelConfig);
        expect(full.model.usage).toEqual(usage);
        expect(full.model.profile).toEqual(profile);

        // 正对照：原地 UPDATE 不改行数，total_changes() 必须检出写入。
        sql.exec("UPDATE bot_profile SET name = name WHERE id = 1");
        expect(totalChanges() - before).toBe(1);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });
});
