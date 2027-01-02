import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { ApiError, conflict } from "../lib/errors";
import { decryptSecret, encryptSecret, maskSecret } from "../lib/secrets";

interface ConfigPersistence {
  getConfigRow(db: SqliteExecutor, key: string): Promise<{ value_json: string } | null>;
  compareAndSetConfig(
    db: SqliteExecutor,
    key: string,
    expectedRaw: string | null,
    nextRaw: string,
    encrypted: boolean,
    now: number,
  ): Promise<boolean>;
}

// 模型与连接器沿用传入 db/tx 的接口。组合根只绑定无状态函数，不保留实例连接或密钥。
let persistence: Readonly<ConfigPersistence> | undefined;
export function bindConfigStore(port: ConfigPersistence) {
  if (persistence) throw new Error("配置存储已绑定");
  persistence = Object.freeze({ ...port });
}

function configStore() {
  if (!persistence) throw new Error("配置存储尚未绑定");
  return persistence;
}

export async function readConfigRow(
  db: SqliteExecutor,
  key: string,
): Promise<{ value_json: string } | null> {
  return configStore().getConfigRow(db, key);
}

export async function compareAndSetConfigValue(
  db: SqliteExecutor,
  key: string,
  expectedRaw: string | null,
  nextRaw: string,
  encrypted: boolean,
  now: number,
): Promise<boolean> {
  return configStore().compareAndSetConfig(db, key, expectedRaw, nextRaw, encrypted, now);
}

export async function readJsonConfig<T>(db: SqliteExecutor, key: string) {
  const row = await configStore().getConfigRow(db, key);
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
  const ok = await configStore().compareAndSetConfig(
    db,
    key,
    expectedRaw,
    JSON.stringify(value),
    encrypted,
    now,
  );
  if (!ok) throw conflict("配置已更新，请刷新后重试");
}

export async function updateEncryptedSecret(
  env: Env,
  previous: string | undefined,
  input: string | undefined,
): Promise<string | undefined> {
  if (input === undefined) return previous;
  return input ? encryptSecret(input, env) : undefined;
}

export async function readSecret(env: Env, encrypted?: string, fallback?: string) {
  const value = encrypted ? await decryptSecret(encrypted, env) : fallback?.trim();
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
