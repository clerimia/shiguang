import type { HouseholdRegistry } from "./durable/household-registry";
import type { UserHub } from "./durable/user-hub";

export interface Env {
  HOUSEHOLD_REGISTRY: DurableObjectNamespace<HouseholdRegistry>;
  USER_HUB: DurableObjectNamespace<UserHub>;
  MEDIA: R2Bucket;
  ASSETS: Fetcher;

  /* vars */
  AUTH_MODE?: "auth0" | "passcode" | "mock";
  HOUSEHOLD_NAME?: string;
  ADMIN_EMAIL?: string;
  AUTH0_DOMAIN?: string;
  AUTH0_CLIENT_ID?: string;
  AGENT_MODEL?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  TIMEZONE?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_SUBJECT?: string;

  /* secrets */
  VAPID_PRIVATE_KEY?: string;
  AUTH0_CLIENT_SECRET?: string;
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
  DAILY_TOKEN_BUDGET?: string;
  RESEND_API_KEY?: string;
  TAVILY_API_KEY?: string;
}
