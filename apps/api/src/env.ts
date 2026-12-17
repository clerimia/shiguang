import type { UserHub } from "./durable/user-hub";
import type { PiDurablePocHub } from "./poc/pi-durable-hub";

/**
 * Minimal structural types for Cloudflare Workflows bindings. Wrangler exposes
 * richer types when `wrangler types` is run, but structural types keep this repo
 * independent from generated declaration files.
 */
export interface WorkflowInstance {
  readonly id?: string;
  status(): Promise<unknown>;
}

export interface WorkflowBinding {
  create(options?: { id?: string; params?: unknown }): Promise<WorkflowInstance>;
  get(id: string): Promise<WorkflowInstance>;
}

export interface Env {
  USER_HUB: DurableObjectNamespace<UserHub>;
  PI_POC_HUB?: DurableObjectNamespace<PiDurablePocHub>;
  MEDIA: R2Bucket;
  ASSETS: Fetcher;
  TASK_WORKFLOW?: WorkflowBinding;
  DREAMING_WORKFLOW?: WorkflowBinding;

  /* vars */
  AGENT_MODEL?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  TIMEZONE?: string;
  USE_WORKFLOWS?: string;

  /* secrets */
  APP_PASSCODE?: string;
  SESSION_SECRET?: string;
  ANTHROPIC_API_KEY?: string;
  LLM_API_KEY?: string;
  LLM_PROVIDER?: string;
  LLM_MODEL?: string;
  LLM_MODEL_FAST?: string;
  LLM_MODEL_BALANCED?: string;
  LLM_MODEL_DEEP?: string;
  LLM_BASE_URL?: string;
  RESEND_API_KEY?: string;
  TAVILY_API_KEY?: string;
}
