import { compareAndSetConfig, getConfigRow } from "../durable/repos/settings";
import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { ApiError, conflict } from "../lib/errors";
import { decryptSecret, encryptSecret, maskSecret } from "../lib/secrets";

export async function readJsonConfig<T>(db: SqliteExecutor, key: string) {
  const row = await getConfigRow(db, key);
  const raw = row?.value_json ?? null;
  let stored: T;
  try {
    stored = JSON.parse(raw ?? "{}") as T;
  } catch {
    stored = {} as T;
  }
  return { raw, stored };
}

export async function saveJsonConfig(
  db: SqliteExecutor,
  key: string,
  expectedRaw: string | null,
  value: unknown,
  encrypted: boolean,
  now: number,
) {
  const ok = await compareAndSetConfig(db, key, expectedRaw, JSON.stringify(value), encrypted, now);
  if (!ok) throw conflict("配置已更新，请刷新后重试");
}

export async function updateEncryptedSecret(
  env: Env,
  previous: string | undefined,
  input: string | undefined,
): Promise<string | undefined> {
  if (input === undefined) return previous;
  return input ? encryptSecret(input, env.SESSION_SECRET ?? "") : undefined;
}

export async function readSecret(env: Env, encrypted?: string, fallback?: string) {
  const value = encrypted
    ? await decryptSecret(encrypted, env.SESSION_SECRET ?? "")
    : fallback?.trim();
  return {
    value: value || undefined,
    source: (encrypted ? "ui" : value ? "env" : "none") as "ui" | "env" | "none",
    configured: Boolean(value),
    masked: value ? maskSecret(value) : null,
  };
}

export async function readConnectorSecret(env: Env, encrypted?: string, fallback?: string) {
  try {
    return { ...(await readSecret(env, encrypted, fallback)), error: undefined as undefined };
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "SECRET_DECRYPT_FAILED") throw error;
    return {
      value: undefined,
      source: "ui" as const,
      configured: false,
      masked: null,
      error: "SECRET_DECRYPT_FAILED" as const,
    };
  }
}
