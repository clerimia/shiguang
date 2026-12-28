import type {
  FeishuConfig,
  FeishuConfigUpdate,
  MomentCaptureRotateResponse,
  MomentCaptureSettings,
  SearchCapability,
  SearchCapabilityUpdate,
} from "@shiguang/shared";
import { toIso } from "@shiguang/shared";
import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { constantTimeEqual } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { decryptSecret, encryptSecret } from "../lib/secrets";
import {
  readConnectorSecret,
  readJsonConfig,
  saveJsonConfig,
  updateEncryptedSecret,
} from "./config-store";

export interface StoredSearchConfig {
  api_key_enc?: string;
  enabled?: boolean;
}

export interface StoredFeishuConfig {
  enabled?: boolean;
  app_id?: string;
  app_secret_enc?: string;
  verification_token_enc?: string;
  encrypt_key_enc?: string;
  allowed_open_id?: string;
}

export interface StoredMomentCaptureConfig {
  token_enc?: string;
  token_preview?: string;
  updated_at?: number;
}

const SEARCH_KEY = "search_config";
const FEISHU_KEY = "feishu_config";
const MOMENT_CAPTURE_KEY = "moment_capture_config";
const MOMENT_CAPTURE_ENDPOINT = "/api/moments/capture" as const;

const formatCaptureTokenPreview = (token: string): string =>
  token.length > 11 ? `sg_cap_****${token.slice(-4)}` : "****";

export async function getMomentCaptureSettings(db: SqliteExecutor): Promise<MomentCaptureSettings> {
  const { stored } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  const enabled = Boolean(stored.token_enc);
  return {
    enabled,
    token_preview: enabled ? (stored.token_preview ?? "sg_cap_****") : null,
    updated_at: stored.updated_at ? toIso(stored.updated_at) : null,
    endpoint_path: MOMENT_CAPTURE_ENDPOINT,
  };
}

export async function rotateMomentCaptureToken(
  db: SqliteExecutor,
  env: Env,
  now = Date.now(),
): Promise<MomentCaptureRotateResponse> {
  const { raw } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const token = `sg_cap_${hex}`;
  const tokenEnc = await encryptSecret(token, env);
  const preview = formatCaptureTokenPreview(token);
  const next: StoredMomentCaptureConfig = {
    token_enc: tokenEnc,
    token_preview: preview,
    updated_at: now,
  };
  await saveJsonConfig(db, MOMENT_CAPTURE_KEY, raw, next, true, now);
  return {
    token,
    settings: {
      enabled: true,
      token_preview: preview,
      updated_at: toIso(now),
      endpoint_path: MOMENT_CAPTURE_ENDPOINT,
    },
  };
}

export async function disableMomentCaptureToken(
  db: SqliteExecutor,
  now = Date.now(),
): Promise<MomentCaptureSettings> {
  const { raw } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  await saveJsonConfig(db, MOMENT_CAPTURE_KEY, raw, { updated_at: now }, false, now);
  return {
    enabled: false,
    token_preview: null,
    updated_at: toIso(now),
    endpoint_path: MOMENT_CAPTURE_ENDPOINT,
  };
}

export async function verifyMomentCaptureToken(
  db: SqliteExecutor,
  env: Env,
  candidate: string | undefined,
): Promise<boolean> {
  if (!candidate || !candidate.trim()) return false;
  const { stored } = await readJsonConfig<StoredMomentCaptureConfig>(db, MOMENT_CAPTURE_KEY);
  if (!stored.token_enc) return false;
  try {
    const expected = await decryptSecret(stored.token_enc, env);
    return constantTimeEqual(candidate.trim(), expected);
  } catch (error) {
    if (error instanceof ApiError && error.code === "SECRET_DECRYPT_FAILED") return false;
    throw error;
  }
}

export async function resolveSearchConfig(
  db: SqliteExecutor,
  env: Env,
  input: SearchCapabilityUpdate = {},
  persist = false,
  now = Date.now(),
): Promise<{ view: SearchCapability; apiKey: string | undefined }> {
  const { raw, stored } = await readJsonConfig<StoredSearchConfig>(db, SEARCH_KEY);
  const next: StoredSearchConfig = {
    ...stored,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    api_key_enc: await updateEncryptedSecret(env, stored.api_key_enc, input.api_key),
  };
  const secret = await readConnectorSecret(env, next.api_key_enc, env.TAVILY_API_KEY);
  const view: SearchCapability = {
    configured: secret.configured,
    source: secret.source,
    masked_key: secret.masked,
    enabled: next.enabled ?? secret.configured,
    ...(secret.error ? { error: secret.error } : {}),
  };
  if (persist) await saveJsonConfig(db, SEARCH_KEY, raw, next, Boolean(next.api_key_enc), now);
  return { view, apiKey: secret.value };
}

export interface ResolvedFeishuSecrets {
  enabled: boolean;
  appId: string;
  appSecret: string | undefined;
  verificationToken: string | undefined;
  encryptKey: string | undefined;
  allowedOpenId: string;
}

export async function resolveFeishuConfig(
  db: SqliteExecutor,
  env: Env,
  input: FeishuConfigUpdate = {},
  persist = false,
  now = Date.now(),
): Promise<{ view: FeishuConfig; secrets: ResolvedFeishuSecrets }> {
  const { raw, stored } = await readJsonConfig<StoredFeishuConfig>(db, FEISHU_KEY);
  const next: StoredFeishuConfig = {
    ...stored,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.app_id !== undefined ? { app_id: input.app_id } : {}),
    ...(input.allowed_open_id !== undefined ? { allowed_open_id: input.allowed_open_id } : {}),
    app_secret_enc: await updateEncryptedSecret(env, stored.app_secret_enc, input.app_secret),
    verification_token_enc: await updateEncryptedSecret(
      env,
      stored.verification_token_enc,
      input.verification_token,
    ),
    encrypt_key_enc: await updateEncryptedSecret(env, stored.encrypt_key_enc, input.encrypt_key),
  };
  const appId = next.app_id?.trim() || env.FEISHU_APP_ID?.trim() || "";
  const allowedOpenId = next.allowed_open_id?.trim() || env.FEISHU_ALLOWED_OPEN_ID?.trim() || "";
  const appSecret = await readConnectorSecret(env, next.app_secret_enc, env.FEISHU_APP_SECRET);
  const verificationToken = await readConnectorSecret(
    env,
    next.verification_token_enc,
    env.FEISHU_VERIFICATION_TOKEN,
  );
  const encryptKey = await readConnectorSecret(env, next.encrypt_key_enc, env.FEISHU_ENCRYPT_KEY);
  const error = appSecret.error ?? verificationToken.error ?? encryptKey.error;
  const configured = Boolean(appId && appSecret.value);
  const source: "ui" | "env" | "none" =
    next.app_id || next.app_secret_enc || next.verification_token_enc
      ? "ui"
      : configured
        ? "env"
        : "none";
  const view: FeishuConfig = {
    configured,
    source,
    enabled: next.enabled ?? configured,
    app_id: appId,
    masked_app_secret: appSecret.masked,
    masked_verification_token: verificationToken.masked,
    masked_encrypt_key: encryptKey.masked,
    allowed_open_id: allowedOpenId,
    webhook_path: "/api/channels/feishu/webhook",
    ...(error ? { error } : {}),
  };
  if (persist) {
    await saveJsonConfig(
      db,
      FEISHU_KEY,
      raw,
      next,
      Boolean(next.app_secret_enc || next.verification_token_enc || next.encrypt_key_enc),
      now,
    );
  }
  return {
    view,
    secrets: {
      enabled: view.enabled,
      appId,
      appSecret: appSecret.value,
      verificationToken: verificationToken.value,
      encryptKey: encryptKey.value,
      allowedOpenId,
    },
  };
}

export async function encryptMcpAuthHeader(
  env: Env,
  authHeader: string | null | undefined,
): Promise<string | null> {
  const trimmed = authHeader?.trim();
  return trimmed ? encryptSecret(trimmed, env) : null;
}

export async function decryptMcpAuthHeader(
  env: Env,
  encrypted: string | null | undefined,
): Promise<string | null> {
  if (!encrypted) return null;
  return decryptSecret(encrypted, env);
}
