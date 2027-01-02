import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  defaultModelsForProvider,
  extractModelCapabilities,
  listCatalogModelsForProvider,
  lookupPiModel,
  modelNameFor,
  modelSupportsTemperature,
  recommendTierForModel,
} from "./model-catalog";

const makeModel = (overrides: Partial<Model<Api>> = {}): Model<Api> => ({
  id: "custom-balanced",
  name: "Custom Balanced",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://api.example.com/v1",
  input: ["text"],
  cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 8_192,
  ...overrides,
});

describe("lookupPiModel", () => {
  it("resolves models across all 14 on-demand provider catalogs", () => {
    const samples: ReadonlyArray<readonly [provider: string, id: string]> = [
      ["anthropic", "claude-fable-5"],
      ["openai", "chat-latest"],
      ["deepseek", "deepseek-flash"],
      ["google", "deep-research-max-preview-04-2026"],
      ["moonshotai", "kimi-k2.6"],
      ["moonshotai-cn", "kimi-k2.6"],
      ["minimax", "MiniMax-M2.7"],
      ["minimax-cn", "MiniMax-M2.7"],
      ["qwen-token-plan-cn", "deepseek-v4-flash-0731"],
      ["zai", "glm-4.7"],
      ["zai-coding-cn", "glm-5.3"],
      ["xai", "grok-4.3"],
      ["mistral", "codestral-2508"],
      ["groq", "openai/gpt-oss-120b"],
    ];

    for (const [provider, id] of samples) {
      const hit = lookupPiModel(id, provider);
      expect(hit, `expected ${provider}/${id} to resolve`).not.toBeNull();
      expect(hit?.provider).toBe(provider);
      expect(hit?.id).toBe(id);
    }
  });

  it("supports trimming, case-insensitive lookup, provider hints, and relay prefixes", () => {
    const trimmed = lookupPiModel("  kimi-k2.6  ", "moonshotai-cn");
    expect(trimmed?.provider).toBe("moonshotai-cn");

    const lower = lookupPiModel("MINIMAX-M2.7", "minimax-cn");
    expect(lower?.provider).toBe("minimax-cn");
    expect(lower?.id).toBe("MiniMax-M2.7");

    const prefixed = lookupPiModel("deepseek/deepseek-flash");
    expect(prefixed?.provider).toBe("deepseek");
    expect(prefixed?.id).toBe("deepseek-flash");

    const unknownPrefix = lookupPiModel("my-relay/kimi-k2.6", "moonshotai-cn");
    expect(unknownPrefix?.provider).toBe("moonshotai-cn");
    expect(unknownPrefix?.id).toBe("kimi-k2.6");
  });

  it("returns null for empty, whitespace, or unknown model IDs", () => {
    expect(lookupPiModel("")).toBeNull();
    expect(lookupPiModel("   ")).toBeNull();
    expect(lookupPiModel("does-not-exist-model-xyz")).toBeNull();
    expect(lookupPiModel("unknown/does-not-exist-model-xyz")).toBeNull();
  });
});

describe("extractModelCapabilities", () => {
  it("maps reasoning, vision, limits, thinking levels, and pricing", () => {
    const textOnly = makeModel({
      reasoning: false,
      input: ["text"],
      contextWindow: 64_000,
      maxTokens: 4_096,
      cost: { input: 1.5, output: 6, cacheRead: 0, cacheWrite: 0 },
    });
    const textCaps = extractModelCapabilities(textOnly);
    expect(textCaps).toMatchObject({
      reasoning: false,
      vision: false,
      context_window: 64_000,
      max_tokens: 4_096,
      cost_input_per_m: 1.5,
      cost_output_per_m: 6,
    });
    expect(Array.isArray(textCaps.thinking_levels)).toBe(true);

    const multimodal = makeModel({
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 16_384,
      cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
    });
    expect(extractModelCapabilities(multimodal)).toMatchObject({
      reasoning: true,
      vision: true,
      context_window: 200_000,
      max_tokens: 16_384,
      cost_input_per_m: 3,
      cost_output_per_m: 15,
    });
  });

  it("extracts capabilities from real catalog models without error", () => {
    const sample = lookupPiModel("claude-fable-5", "anthropic");
    expect(sample).not.toBeNull();
    const caps = extractModelCapabilities(sample!);
    expect(caps.context_window).toBeGreaterThan(0);
    expect(caps.max_tokens).toBeGreaterThan(0);
    expect(Array.isArray(caps.thinking_levels)).toBe(true);
  });
});

describe("modelSupportsTemperature", () => {
  it("defaults to true unless compat.supportsTemperature is explicitly false", () => {
    expect(modelSupportsTemperature({ compat: undefined })).toBe(true);
    expect(modelSupportsTemperature({ compat: {} })).toBe(true);
    expect(
      modelSupportsTemperature({
        compat: { supportsTemperature: true } as Model<Api>["compat"],
      }),
    ).toBe(true);
    expect(
      modelSupportsTemperature({
        compat: { supportsTemperature: false } as Model<Api>["compat"],
      }),
    ).toBe(false);
    expect(
      modelSupportsTemperature({
        compat: "unexpected" as unknown as Model<Api>["compat"],
      }),
    ).toBe(true);
  });

  it("returns boolean results for real catalog entries", () => {
    for (const model of listCatalogModelsForProvider("openai").slice(0, 10)) {
      expect(typeof modelSupportsTemperature(model)).toBe("boolean");
    }
  });
});

describe("recommendTierForModel", () => {
  it("classifies by ID pattern first", () => {
    for (const id of [
      "claude-haiku-4-5",
      "gpt-4.1-mini",
      "deepseek-flash",
      "gemini-nano",
      "model-lite",
      "llama-small",
      "chat-instant",
      "glm-highspeed",
      "glm-air",
    ]) {
      expect(
        recommendTierForModel(
          makeModel({ id, cost: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 } }),
        ),
      ).toBe("fast");
    }

    for (const id of [
      "claude-opus-5",
      "gpt-5.4-pro",
      "model-astra",
      "claude-fable-5",
      "model-cyber",
      "model-ultra",
      "model-max",
      "o1",
      "o3-pro",
      "o4",
    ]) {
      expect(
        recommendTierForModel(
          makeModel({ id, cost: { input: 0.1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
        ),
      ).toBe("deep");
    }
  });

  it("falls back to output token pricing thresholds and balanced default", () => {
    expect(
      recommendTierForModel(
        makeModel({ id: "plain-a", cost: { input: 0.5, output: 3, cacheRead: 0, cacheWrite: 0 } }),
      ),
    ).toBe("fast");
    expect(
      recommendTierForModel(
        makeModel({ id: "plain-b", cost: { input: 5, output: 18, cacheRead: 0, cacheWrite: 0 } }),
      ),
    ).toBe("deep");
    expect(
      recommendTierForModel(
        makeModel({ id: "plain-c", cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 } }),
      ),
    ).toBe("balanced");
    expect(
      recommendTierForModel(
        makeModel({ id: "plain-free", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
      ),
    ).toBe("balanced");
  });
});

describe("listCatalogModelsForProvider and defaultModelsForProvider", () => {
  it("lists bundled models only for anthropic and openai", () => {
    const anthropic = listCatalogModelsForProvider("anthropic");
    const openai = listCatalogModelsForProvider("openai");
    expect(anthropic.length).toBeGreaterThan(0);
    expect(openai.length).toBeGreaterThan(0);
    expect(anthropic.every((m) => m.provider === "anthropic")).toBe(true);
    expect(openai.every((m) => m.provider === "openai")).toBe(true);
    expect(listCatalogModelsForProvider("openai_compatible")).toEqual([]);
    expect(listCatalogModelsForProvider("mock")).toEqual([]);
  });

  it("returns valid tier defaults and defensive copies for every provider", () => {
    const anthropic = defaultModelsForProvider("anthropic");
    expect(anthropic.fast).toBeTruthy();
    expect(anthropic.balanced).toBeTruthy();
    expect(anthropic.deep).toBeTruthy();

    anthropic.fast = "mutated";
    expect(defaultModelsForProvider("anthropic").fast).not.toBe("mutated");

    const openai = defaultModelsForProvider("openai");
    expect(openai.fast).toBeTruthy();
    expect(openai.balanced).toBeTruthy();
    expect(openai.deep).toBeTruthy();

    expect(defaultModelsForProvider("openai_compatible")).toEqual({
      fast: "gpt-4.1-mini",
      balanced: "gpt-4.1-mini",
      deep: "gpt-4.1-mini",
    });
    expect(defaultModelsForProvider("mock")).toEqual({
      fast: "mock-1",
      balanced: "mock-1",
      deep: "mock-1",
    });
  });
});

describe("modelNameFor", () => {
  it("applies tier-specific env precedence, trims whitespace, and falls back to anthropic defaults", () => {
    const defaults = defaultModelsForProvider("anthropic");

    expect(modelNameFor("fast", {})).toBe(defaults.fast);
    expect(modelNameFor("balanced", {})).toBe(defaults.balanced);
    expect(modelNameFor("deep", {})).toBe(defaults.deep);

    expect(
      modelNameFor("fast", {
        LLM_MODEL_FAST: "  fast-model  ",
        LLM_MODEL: "general-model",
        AGENT_MODEL: "agent-model",
      }),
    ).toBe("fast-model");
    expect(
      modelNameFor("fast", {
        LLM_MODEL_FAST: "   ",
        LLM_MODEL: " general-model ",
        AGENT_MODEL: "agent-model",
      }),
    ).toBe("general-model");
    expect(modelNameFor("fast", { AGENT_MODEL: " agent-model " })).toBe("agent-model");

    expect(
      modelNameFor("balanced", {
        LLM_MODEL_BALANCED: " balanced-model ",
        LLM_MODEL: "general-model",
        AGENT_MODEL: "agent-model",
      }),
    ).toBe("balanced-model");
    expect(
      modelNameFor("balanced", {
        LLM_MODEL: " general-model ",
        AGENT_MODEL: "agent-model",
      }),
    ).toBe("general-model");

    expect(
      modelNameFor("deep", {
        LLM_MODEL_DEEP: " deep-model ",
        AGENT_MODEL: "agent-model",
        LLM_MODEL: "general-model",
      }),
    ).toBe("deep-model");
    expect(
      modelNameFor("deep", {
        AGENT_MODEL: " agent-model ",
        LLM_MODEL: "general-model",
      }),
    ).toBe("agent-model");
    expect(modelNameFor("deep", { LLM_MODEL: " general-model " })).toBe("general-model");
  });
});
