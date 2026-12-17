import type {
  ContextBaseline,
  CostTier,
  ExecutionProfile,
  ModelTier,
  SessionKind,
  TaskSource,
  ToolSet,
} from "@shiguang/shared";

export interface CostBudget {
  maxSteps: number;
  maxOutputTokens: number;
}

export const COST_BUDGETS: Record<CostTier, CostBudget> = {
  economy: { maxSteps: 4, maxOutputTokens: 900 },
  standard: { maxSteps: 6, maxOutputTokens: 1800 },
  premium: { maxSteps: 10, maxOutputTokens: 3200 },
};

export const TOOL_SETS: Record<ToolSet, string[]> = {
  conversation: [
    "corridor_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "set_follow_up",
    "create_task",
    "web_search",
    "web_fetch",
    "send_message",
    "send_email",
    "report_result",
  ],
  task: [
    "corridor_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "web_search",
    "web_fetch",
    "send_message",
    "send_email",
    "report_result",
  ],
  routine: [
    "corridor_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "web_search",
    "web_fetch",
    "send_message",
    "report_result",
  ],
  routine_setup: [
    "corridor_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "set_follow_up",
    "create_task",
    "web_search",
    "web_fetch",
    "send_message",
    "send_email",
    "create_routine",
    "report_result",
  ],
  dreaming: [
    "corridor_search",
    "memory_list",
    "memory_read",
    "memory_write",
    "memory_delete",
    "publish_briefing",
    "report_result",
  ],
};

/** Default profile per session kind; a routine run is a task with its own budget. */
const DEFAULTS: Record<SessionKind, ExecutionProfile> = {
  main_chat: {
    model_tier: "fast",
    cost_tier: "standard",
    context_baseline: "accumulated",
    tool_set: "conversation",
  },
  task: {
    model_tier: "deep",
    cost_tier: "standard",
    context_baseline: "self_contained",
    tool_set: "task",
  },
  routine_setup: {
    model_tier: "fast",
    cost_tier: "standard",
    context_baseline: "accumulated",
    tool_set: "routine_setup",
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
  source: TaskSource;
  modelTier?: ModelTier;
  costTier?: CostTier;
}): ExecutionProfile => {
  const base =
    input.kind === "task" && input.source === "routine_schedule"
      ? {
          model_tier: "fast" as ModelTier,
          cost_tier: "economy" as CostTier,
          context_baseline: "self_contained" as ContextBaseline,
          tool_set: "routine" as ToolSet,
        }
      : DEFAULTS[input.kind];
  return {
    model_tier: input.modelTier ?? base.model_tier,
    cost_tier: input.costTier ?? base.cost_tier,
    context_baseline: base.context_baseline,
    tool_set: base.tool_set,
  };
};

export const maxTurnsFor = (profile: ExecutionProfile): number =>
  profile.tool_set === "dreaming"
    ? Math.max(COST_BUDGETS[profile.cost_tier].maxSteps, 8)
    : COST_BUDGETS[profile.cost_tier].maxSteps;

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
  switch (tier) {
    case "fast":
      return env.LLM_MODEL_FAST?.trim() || configured || agent || "claude-haiku-4-5";
    case "balanced":
      return env.LLM_MODEL_BALANCED?.trim() || configured || agent || "claude-sonnet-5-5";
    case "deep":
      return env.LLM_MODEL_DEEP?.trim() || agent || configured || "claude-opus-4-1";
  }
};
