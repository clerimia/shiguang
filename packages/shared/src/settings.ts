import { z } from "zod";
import { notificationPreferencesSchema } from "./notifications";
import { fontScaleSchema, idSchema, isoTimestampSchema, timeOfDaySchema } from "./primitives";
import {
  machineInstallationCreateSchema,
  machineInstallationProgressSchema,
  machineInstallationSchema,
  machineInstallationStatusSchema,
  machineMaintenanceSchema,
  machineNodeSchema,
  machineNodeUpdateSchema,
  machinePairingSchema,
  machinePairSchema,
  machinePatchSchema,
  machineRegisterSchema,
  machineReleaseSchema,
  machineTokenRotateResponseSchema,
  machineViewReleaseRequestSchema,
  machineViewReleaseResponseSchema,
  machineViewSchema,
  type MachineInstallation,
  type MachineInstallationCreate,
  type MachineInstallationProgress,
  type MachineInstallationStatus,
  type MachineMaintenance,
  type MachineNode,
  type MachineNodeUpdateRequest,
  type MachinePairing,
  type MachinePatch,
  type MachineRegisterRequest,
  type MachineTokenRotateResponse,
  type MachineView,
  type MachineViewReleaseRequest,
  type MachineViewReleaseResponse,
} from "./settings-machine";

export {
  machineInstallationCreateSchema,
  machineInstallationProgressSchema,
  machineInstallationSchema,
  machineInstallationStatusSchema,
  machineMaintenanceSchema,
  machineNodeSchema,
  machineNodeUpdateSchema,
  machinePairingSchema,
  machinePairSchema,
  machinePatchSchema,
  machineRegisterSchema,
  machineReleaseSchema,
  machineTokenRotateResponseSchema,
  machineViewReleaseRequestSchema,
  machineViewReleaseResponseSchema,
  machineViewSchema,
  type MachineInstallation,
  type MachineInstallationCreate,
  type MachineInstallationProgress,
  type MachineInstallationStatus,
  type MachineMaintenance,
  type MachineNode,
  type MachineNodeUpdateRequest,
  type MachinePairing,
  type MachinePatch,
  type MachineRegisterRequest,
  type MachineTokenRotateResponse,
  type MachineView,
  type MachineViewReleaseRequest,
  type MachineViewReleaseResponse,
};

/* ------------------------------------------------------------------ */
/* Execution profile                                                   */
/* ------------------------------------------------------------------ */

export const modelTierSchema = z.enum(["fast", "balanced", "deep"]);
export type ModelTier = z.infer<typeof modelTierSchema>;

export const costTierSchema = z.enum(["economy", "standard", "premium"]);
export type CostTier = z.infer<typeof costTierSchema>;

/** `accumulated` replays the session history; `self_contained` starts clean. */
export const contextBaselineSchema = z.enum(["accumulated", "self_contained"]);
export type ContextBaseline = z.infer<typeof contextBaselineSchema>;

export const toolSetSchema = z.enum(["channel_root", "task", "dreaming"]);
export type ToolSet = z.infer<typeof toolSetSchema>;

export const executionProfileSchema = z.object({
  model_tier: modelTierSchema,
  cost_tier: costTierSchema,
  context_baseline: contextBaselineSchema,
  tool_set: toolSetSchema,
});
export type ExecutionProfile = z.infer<typeof executionProfileSchema>;

export const profileSettingsSchema = z.object({
  model_tier: modelTierSchema.nullable().optional(),
  cost_tier: costTierSchema.nullable().optional(),
});
export type ProfileSettings = z.infer<typeof profileSettingsSchema>;

export const profileSettingsResponseSchema = z.object({
  model_tier: modelTierSchema.nullable(),
  cost_tier: costTierSchema.nullable(),
});
export type ProfileSettingsResponse = z.infer<typeof profileSettingsResponseSchema>;

/* ------------------------------------------------------------------ */
/* Settings (4 groups: account / model / capabilities / general)       */
/* ------------------------------------------------------------------ */

const secretInputSchema = z
  .string()
  .trim()
  .max(4096)
  .regex(/^[\x21-\x7e]*$/)
  .optional();

const budgetSchema = z.number().int().nonnegative().nullable();

const keyStatusSchema = z.object({
  configured: z.boolean(),
  source: z.enum(["ui", "env", "none"]),
  masked_key: z.string().nullable(),
});

const httpsBaseUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!value) return true;
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      );
    } catch {
      return false;
    }
  }, "请输入 HTTPS 服务地址");

const mcpEndpointUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.hash) return false;
      if (url.protocol === "https:") return true;
      return (
        url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
      );
    } catch {
      return false;
    }
  }, "请输入有效的 HTTPS（或本地 HTTP）MCP 服务地址");

/* Group 1: Account & Security */
export const accountSettingsSchema = z.object({
  auth_mode: z.literal("passcode"),
  session_version: z.number().int().positive(),
});
export type AccountSettings = z.infer<typeof accountSettingsSchema>;

/* Group 2: Model & Usage */
export const modelAvailabilitySchema = z.enum(["unconfigured", "unverified", "ready", "blocked"]);
export type ModelAvailability = z.infer<typeof modelAvailabilitySchema>;

export const modelFailureReasonSchema = z.enum([
  "not_configured",
  "auth_failed",
  "invalid_model",
  "insufficient_balance",
  "daily_limit",
  "rate_limited",
  "unavailable",
]);
export type ModelFailureReason = z.infer<typeof modelFailureReasonSchema>;

export const modelFailureSchema = z.strictObject({
  reason: modelFailureReasonSchema,
  retry_after: z.int().nonnegative().optional(),
});
export type ModelFailure = z.infer<typeof modelFailureSchema>;

const modelFailureFields = modelFailureSchema.partial().shape;
export const modelStatusSchema = z.strictObject({
  availability: modelAvailabilitySchema,
  ...modelFailureFields,
});
export type ModelStatus = z.infer<typeof modelStatusSchema>;

export const modelProbeResponseSchema = z.object({
  ...modelFailureFields,
  status: z.enum(["healthy", "automatic", "cooldown", "daily_limit", "failed", "recovered"]),
});
export type ModelProbeResponse = z.infer<typeof modelProbeResponseSchema>;

export const modelProviderSchema = z.enum(["anthropic", "openai", "openai_compatible", "mock"]);
export type ModelProvider = z.infer<typeof modelProviderSchema>;

/** Aligned with @earendil-works/pi-ai EXTENDED_THINKING_LEVELS. */
export const thinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;

export const modelCapabilitiesSchema = z.object({
  reasoning: z.boolean(),
  vision: z.boolean(),
  context_window: z.number().int().nonnegative(),
  max_tokens: z.number().int().nonnegative(),
  thinking_levels: z.array(z.string()),
  cost_input_per_m: z.number().nonnegative(),
  cost_output_per_m: z.number().nonnegative(),
});
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const discoveredModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  catalog_match: z.boolean(),
  recommended_tier: modelTierSchema.nullable(),
  capabilities: modelCapabilitiesSchema.nullable(),
});
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;

export const modelDiscoverRequestSchema = z
  .object({
    provider: modelProviderSchema.nullable().optional(),
    base_url: httpsBaseUrlSchema.optional(),
    api_key: secretInputSchema,
  })
  .strict();
export type ModelDiscoverRequest = z.infer<typeof modelDiscoverRequestSchema>;

export const modelDiscoverResponseSchema = z.object({
  ...modelFailureFields,
  ok: z.boolean(),
  source: z.enum(["endpoint", "catalog", "mock"]),
  models: z.array(discoveredModelSchema),
  error: z.string().optional(),
});
export type ModelDiscoverResponse = z.infer<typeof modelDiscoverResponseSchema>;

export const modelTierModelsSchema = z
  .object({
    fast: z.string().trim().max(256).optional(),
    balanced: z.string().trim().max(256).optional(),
    deep: z.string().trim().max(256).optional(),
  })
  .strict();
export type ModelTierModels = z.infer<typeof modelTierModelsSchema>;

export const modelConfigUpdateSchema = z
  .object({
    provider: modelProviderSchema.nullable().optional(),
    base_url: httpsBaseUrlSchema.optional(),
    model: z.string().trim().max(256).optional(),
    api_key: secretInputSchema,
    thinking_level: thinkingLevelSchema.nullable().optional(),
    daily_token_budget: budgetSchema.optional(),
    tier_models: modelTierModelsSchema.optional(),
  })
  .strict();
export type ModelConfigUpdate = z.infer<typeof modelConfigUpdateSchema>;

export const modelConfigSchema = keyStatusSchema.extend({
  ...modelStatusSchema.shape,
  provider: modelProviderSchema,
  base_url: z.string(),
  model: z.string(),
  thinking_level: thinkingLevelSchema.nullable().default(null),
  daily_token_budget: budgetSchema,
  tier_models: z
    .object({
      fast: z.string(),
      balanced: z.string(),
      deep: z.string(),
    })
    .default({ fast: "", balanced: "", deep: "" }),
  active_capabilities: modelCapabilitiesSchema.nullable().optional(),
});
export type ModelConfig = z.infer<typeof modelConfigSchema>;

const usageCount = z.number().int().nonnegative();
const usageTotalsSchema = z.object({
  input_tokens: usageCount,
  output_tokens: usageCount,
  total_tokens: usageCount,
  calls: usageCount,
  unclassified_tokens: usageCount,
});
export const settingsUsageSchema = z.object({
  today: usageTotalsSchema,
  last_7_days: usageTotalsSchema,
  last_30_days: usageTotalsSchema,
  daily: z.array(usageTotalsSchema.extend({ date: z.string() })),
  daily_token_budget: budgetSchema,
  budget_exhausted: z.boolean(),
  circuit_open: z.boolean(),
});
export type SettingsUsage = z.infer<typeof settingsUsageSchema>;

/* Group 3: Capabilities & Connectors (Search, Feishu DM, MCP, Skills, VPS Machine) */
export const searchCapabilitySchema = keyStatusSchema.extend({
  enabled: z.boolean(),
  error: z.literal("SECRET_DECRYPT_FAILED").optional(),
});
export type SearchCapability = z.infer<typeof searchCapabilitySchema>;

export const searchCapabilityUpdateSchema = z
  .object({
    api_key: secretInputSchema,
    enabled: z.boolean().optional(),
  })
  .strict();
export type SearchCapabilityUpdate = z.infer<typeof searchCapabilityUpdateSchema>;

export const feishuConfigSchema = z.object({
  configured: z.boolean(),
  source: z.enum(["ui", "env", "none"]),
  enabled: z.boolean(),
  app_id: z.string(),
  masked_app_secret: z.string().nullable(),
  masked_verification_token: z.string().nullable(),
  masked_encrypt_key: z.string().nullable(),
  allowed_open_id: z.string(),
  webhook_path: z.string().default("/api/channels/feishu/webhook"),
  error: z.literal("SECRET_DECRYPT_FAILED").optional(),
});
export type FeishuConfig = z.infer<typeof feishuConfigSchema>;

export const feishuConfigUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    app_id: z.string().trim().max(128).optional(),
    app_secret: secretInputSchema,
    verification_token: secretInputSchema,
    encrypt_key: secretInputSchema,
    allowed_open_id: z.string().trim().max(128).optional(),
  })
  .strict();
export type FeishuConfigUpdate = z.infer<typeof feishuConfigUpdateSchema>;

export const mcpTransportSchema = z.enum(["streamable_http", "sse"]);
export type McpTransport = z.infer<typeof mcpTransportSchema>;

export const mcpServerSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(80),
  url: z.string(),
  transport: mcpTransportSchema,
  enabled: z.boolean(),
  require_approval: z.boolean(),
  allowed_tools: z.array(z.string()),
  has_auth_header: z.boolean(),
  masked_auth_header: z.string().nullable(),
  last_checked_at: isoTimestampSchema.nullable(),
  last_status: z.enum(["unknown", "ok", "error"]),
  last_error: z.string().nullable(),
  tools_count: z.number().int().nonnegative(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type McpServer = z.infer<typeof mcpServerSchema>;

export const mcpServerCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    url: mcpEndpointUrlSchema,
    transport: mcpTransportSchema.default("streamable_http"),
    enabled: z.boolean().default(true),
    require_approval: z.boolean().default(true),
    allowed_tools: z.array(z.string().trim().min(1).max(128)).max(100).default([]),
    auth_header: z.string().trim().max(4096).optional(),
  })
  .strict();
export type McpServerCreateRequest = z.infer<typeof mcpServerCreateSchema>;

export const mcpServerUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    url: mcpEndpointUrlSchema.optional(),
    transport: mcpTransportSchema.optional(),
    enabled: z.boolean().optional(),
    require_approval: z.boolean().optional(),
    allowed_tools: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    auth_header: z.string().trim().max(4096).nullable().optional(),
  })
  .strict();
export type McpServerUpdateRequest = z.infer<typeof mcpServerUpdateSchema>;

export const skillItemSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(80),
  path: z.string().min(1).max(256),
  description: z.string().max(400),
  enabled: z.boolean(),
  source: z.enum(["builtin", "memory", "machine"]),
  updated_at: isoTimestampSchema,
});
export type SkillItem = z.infer<typeof skillItemSchema>;

export const skillUpdateSchema = z.object({ enabled: z.boolean() }).strict();
export type SkillUpdateRequest = z.infer<typeof skillUpdateSchema>;

export const capabilitiesConfigSchema = z.object({
  search: searchCapabilitySchema,
  feishu: feishuConfigSchema,
  mcp_servers: z.array(mcpServerSchema),
  skills: z.array(skillItemSchema),
  machine: machineNodeSchema.nullable(),
  machines: z.array(machineNodeSchema).optional(),
});
export type CapabilitiesConfig = z.infer<typeof capabilitiesConfigSchema>;

export const capabilitiesConfigUpdateSchema = z
  .object({
    search: searchCapabilityUpdateSchema.optional(),
    feishu: feishuConfigUpdateSchema.optional(),
  })
  .strict();
export type CapabilitiesConfigUpdate = z.infer<typeof capabilitiesConfigUpdateSchema>;

export const capabilityTestSchema = z.discriminatedUnion("capability", [
  searchCapabilityUpdateSchema.extend({ capability: z.literal("search") }),
  feishuConfigUpdateSchema.extend({ capability: z.literal("feishu") }),
  z.object({ capability: z.literal("mcp"), server_id: idSchema }),
  z.object({ capability: z.literal("machine"), node_id: idSchema.optional() }),
]);
export type CapabilityTestRequest = z.infer<typeof capabilityTestSchema>;

export const connectionTestResponseSchema = z.object({
  ok: z.boolean(),
  latency_ms: z.number().int().nonnegative(),
  detail: z.string().optional(),
  error: z.string().optional(),
});
export type ConnectionTestResponse = z.infer<typeof connectionTestResponseSchema>;

export const modelTestResponseSchema = connectionTestResponseSchema.extend({
  ...modelFailureFields,
  model: z.string(),
});
export type ModelTestResponse = z.infer<typeof modelTestResponseSchema>;

/* Group 4: General */
export const generalSettingsSchema = z.strictObject({
  owner_display_name: z.string().trim().min(1).max(40),
  bot_name: z.string().max(40),
  avatar_url: z.string().nullable(),
  briefing_time: timeOfDaySchema,
  evening_briefing_time: timeOfDaySchema,
  timezone: z.string(),
  font_scale: fontScaleSchema,
  notifications: notificationPreferencesSchema,
});
export type GeneralSettings = z.infer<typeof generalSettingsSchema>;

export const settingsOverviewSchema = z.object({
  account: accountSettingsSchema,
  model: z.object({
    config: modelConfigSchema,
    profile: profileSettingsResponseSchema,
    usage: settingsUsageSchema,
  }),
  capabilities: capabilitiesConfigSchema,
  general: generalSettingsSchema,
});
export type SettingsOverview = z.infer<typeof settingsOverviewSchema>;
