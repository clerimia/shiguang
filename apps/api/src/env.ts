import type { UserHub } from "./durable/user-hub";

export interface Env {
  RECOVERY_MODE?: string;
  MAINTENANCE_MODE?: string;
  USER_HUB: DurableObjectNamespace<UserHub>;
  MEDIA: R2Bucket;
  BACKUP_BUCKET?: R2Bucket;
  ASSETS: Fetcher;

  /* vars */
  APP_ENV?: "development" | "test" | "production";
  APP_VERSION?: string;
  AUTH_MODE?: "passcode" | "mock";
  PUBLIC_SHARE_ENABLED?: string;
  BOT_NAME?: string;
  AGENT_MODEL?: string;
  TIMEZONE?: string;
  PUBLIC_BASE_URL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_SUBJECT?: string;
  MACHINE_RELEASE_VERSION?: string;
  MACHINE_RELEASE_PUBLIC_KEY?: string;
  MACHINE_RELEASE_BASE_URL?: string;

  /* secrets (all sensitive runtime configs can also be saved encrypted in UserHub DO) */
  APP_PASSCODE?: string;
  SESSION_SECRET?: string;
  DATA_ENCRYPTION_KEY?: string;
  DATA_ENCRYPTION_KEY_ID?: string;
  DATA_ENCRYPTION_KEYRING?: string;
  ANTHROPIC_API_KEY?: string;
  LLM_API_KEY?: string;
  LLM_PROVIDER?: string;
  LLM_MODEL?: string;
  LLM_MODEL_FAST?: string;
  LLM_MODEL_BALANCED?: string;
  LLM_MODEL_DEEP?: string;
  LLM_BASE_URL?: string;
  DAILY_TOKEN_BUDGET?: string;
  TAVILY_API_KEY?: string;
  FEISHU_APP_ID?: string;
  FEISHU_APP_SECRET?: string;
  FEISHU_VERIFICATION_TOKEN?: string;
  FEISHU_ENCRYPT_KEY?: string;
  FEISHU_ALLOWED_OPEN_ID?: string;
  MACHINE_TOKEN?: string;
  VAPID_PRIVATE_KEY?: string;

  /* staging safety flags (default false/unset in production and development) */
  DISABLE_OUTBOUND_DELIVERY?: string;
  DISABLE_PAID_MODELS?: string;
  DISABLE_AUTO_RHYTHM?: string;
}
