import type {
  ContextBaseline,
  CostTier,
  ExecutionProfile,
  ModelTier,
  SessionKind,
  TaskEffort,
  TaskSource,
  ThinkingLevel,
  ToolSet,
} from "@shiguang/shared";
import { defaultModelsForProvider } from "./model-catalog";
export { MEMORY_IMPORT_TOOL_NAMES } from "./machine-policy";

export interface CostBudget {
  maxSteps: number;
  maxOutputTokens: number;
}

export const COST_BUDGETS: Record<CostTier, CostBudget> = {
  economy: { maxSteps: 4, maxOutputTokens: 900 },
  standard: { maxSteps: 6, maxOutputTokens: 1800 },
  premium: { maxSteps: 10, maxOutputTokens: 3200 },
};

export const THINKING_BUDGETS: Record<ThinkingLevel, CostBudget> = {
  off: { maxSteps: 4, maxOutputTokens: 1200 },
  minimal: { maxSteps: 5, maxOutputTokens: 1400 },
  low: { maxSteps: 6, maxOutputTokens: 1800 },
  medium: { maxSteps: 6, maxOutputTokens: 2400 },
  high: { maxSteps: 8, maxOutputTokens: 3200 },
  xhigh: { maxSteps: 10, maxOutputTokens: 4096 },
  max: { maxSteps: 12, maxOutputTokens: 4096 },
};

export const costTierForThinkingLevel = (level: ThinkingLevel): CostTier => {
  if (level === "off" || level === "minimal") return "economy";
  if (level === "high" || level === "xhigh" || level === "max") return "premium";
  return "standard";
};

export const MACHINE_TOOL_NAMES = [
  "device_list",
  "machine_list",
  "machine_read",
  "machine_write",
  "machine_exec",
  "machine_browser",
] as const;

export const CAPABILITIES_TOOL_NAMES = [
  "web_search",
  "web_fetch",
  "mcp_list_tools",
  "mcp_call",
  "skill_load",
] as const;

export const TOOL_SETS: Record<ToolSet, string[]> = {
  channel_root: [
    "moment_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "task_start",
    "task_list",
    "task_get",
    "task_update",
    "task_cancel",
    "schedule_list",
    "schedule_get",
    "schedule_create",
    "schedule_update",
    "schedule_remove",
    ...CAPABILITIES_TOOL_NAMES,
    "publish_artifact",
    "list_artifacts",
    "read_artifact",
    "send_message",
    "report_result",
  ],
  task: [
    "moment_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "schedule_list",
    "schedule_get",
    "schedule_create",
    "schedule_update",
    "schedule_remove",
    ...CAPABILITIES_TOOL_NAMES,
    "publish_artifact",
    "list_artifacts",
    "read_artifact",
    ...MACHINE_TOOL_NAMES,
    "send_message",
    "report_result",
  ],
  dreaming: [
    "moment_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "memory_delete",
    "list_artifacts",
    "report_result",
  ],
};

const EFFORT_PROFILES: Record<TaskEffort, { model_tier: ModelTier; cost_tier: CostTier }> = {
  low: { model_tier: "fast", cost_tier: "economy" },
  medium: { model_tier: "balanced", cost_tier: "standard" },
  high: { model_tier: "deep", cost_tier: "premium" },
};

export const profileForEffort = (effort: TaskEffort = "medium"): ExecutionProfile => {
  const tier = EFFORT_PROFILES[effort];
  return {
    model_tier: tier.model_tier,
    cost_tier: tier.cost_tier,
    context_baseline: "self_contained",
    tool_set: "task",
  };
};

const DEFAULTS: Record<SessionKind, ExecutionProfile> = {
  channel_root: {
    model_tier: "fast",
    cost_tier: "standard",
    context_baseline: "accumulated",
    tool_set: "channel_root",
  },
  task: {
    model_tier: "balanced",
    cost_tier: "standard",
    context_baseline: "self_contained",
    tool_set: "task",
  },
  dreaming: {
    model_tier: "deep",
    cost_tier: "standard",
    context_baseline: "self_contained",
    tool_set: "dreaming",
  },
};

export const profileFor = (input: {
  kind: SessionKind;
  source?: TaskSource;
  effort?: TaskEffort;
  modelTier?: ModelTier;
  costTier?: CostTier;
  thinkingLevel?: ThinkingLevel | null;
}): ExecutionProfile => {
  const base: ExecutionProfile =
    input.kind === "task"
      ? profileForEffort(input.effort ?? "medium")
      : {
          ...DEFAULTS[input.kind],
          context_baseline: DEFAULTS[input.kind].context_baseline as ContextBaseline,
        };
  const derivedCost = input.thinkingLevel
    ? costTierForThinkingLevel(input.thinkingLevel)
    : undefined;
  return {
    model_tier: input.modelTier ?? base.model_tier,
    cost_tier: input.costTier ?? derivedCost ?? base.cost_tier,
    context_baseline: base.context_baseline,
    tool_set: base.tool_set,
  };
};

export const maxTurnsFor = (
  profile: ExecutionProfile,
  thinkingLevel?: ThinkingLevel | null,
): number => {
  const base = thinkingLevel
    ? THINKING_BUDGETS[thinkingLevel].maxSteps
    : COST_BUDGETS[profile.cost_tier].maxSteps;
  return profile.tool_set === "dreaming" ? Math.max(base, 8) : base;
};

export const maxOutputTokensFor = (
  profile: ExecutionProfile,
  thinkingLevel?: ThinkingLevel | null,
): number =>
  thinkingLevel
    ? THINKING_BUDGETS[thinkingLevel].maxOutputTokens
    : COST_BUDGETS[profile.cost_tier].maxOutputTokens;

export const modelNameFor = (
  tier: ModelTier,
  env: {
    LLM_MODEL?: string;
    AGENT_MODEL?: string;
    LLM_MODEL_FAST?: string;
    LLM_MODEL_BALANCED?: string;
    LLM_MODEL_DEEP?: string;
  },
): string => {
  const configured = env.LLM_MODEL?.trim();
  const agent = env.AGENT_MODEL?.trim();
  const defaults = defaultModelsForProvider("anthropic");
  switch (tier) {
    case "fast":
      return env.LLM_MODEL_FAST?.trim() || configured || agent || defaults.fast;
    case "balanced":
      return env.LLM_MODEL_BALANCED?.trim() || configured || agent || defaults.balanced;
    case "deep":
      return env.LLM_MODEL_DEEP?.trim() || agent || configured || defaults.deep;
  }
};
