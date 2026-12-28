import type { Bot, BotUpdate, OwnerPreferencesUpdate, OwnerProfile } from "@shiguang/shared";
import { toIso } from "@shiguang/shared";
import type { SqliteExecutor } from "../sqlite";

interface BotProfileRow {
  id: number;
  name: string;
  avatar_url: string | null;
  owner_display_name: string;
  font_scale: "normal" | "large";
  briefing_time: string;
  evening_briefing_time: string;
  timezone: string;
  created_at: number;
  updated_at: number;
}

type BotSettingsUpdate = Pick<
  BotUpdate,
  "name" | "avatar_url" | "briefing_time" | "evening_briefing_time" | "timezone"
>;
type BotSettings = Pick<Bot, keyof BotSettingsUpdate | "created_at" | "updated_at">;

const mapBot = (row: BotProfileRow): BotSettings => ({
  name: row.name,
  avatar_url: row.avatar_url,
  briefing_time: row.briefing_time,
  evening_briefing_time: row.evening_briefing_time || "21:00",
  timezone: row.timezone || "Asia/Shanghai",
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const mapOwner = (row: BotProfileRow): OwnerProfile => ({
  display_name: row.owner_display_name || "我",
  font_scale: row.font_scale === "large" ? "large" : "normal",
  updated_at: toIso(row.updated_at)!,
});

const getProfileRow = async (db: SqliteExecutor): Promise<BotProfileRow> => {
  const row = await db.get<BotProfileRow>(`SELECT * FROM bot_profile WHERE id = 1`);
  if (!row) throw new Error("bot_profile 尚未初始化");
  return row;
};

export const getBotProfile = async (db: SqliteExecutor): Promise<BotSettings> =>
  mapBot(await getProfileRow(db));

export const getOwnerProfile = async (db: SqliteExecutor): Promise<OwnerProfile> =>
  mapOwner(await getProfileRow(db));

export const updateBotProfile = async (
  db: SqliteExecutor,
  update: BotSettingsUpdate,
  now: number,
): Promise<BotSettings> => {
  const current = await getProfileRow(db);
  await db.run(
    `UPDATE bot_profile
        SET name = ?, avatar_url = ?,
            briefing_time = ?, evening_briefing_time = ?, timezone = ?, updated_at = ?
      WHERE id = 1`,
    update.name ?? current.name,
    update.avatar_url !== undefined ? update.avatar_url : current.avatar_url,
    update.briefing_time ?? current.briefing_time,
    update.evening_briefing_time ?? current.evening_briefing_time,
    update.timezone ?? current.timezone,
    now,
  );
  return getBotProfile(db);
};

export const updateOwnerPreferences = async (
  db: SqliteExecutor,
  update: OwnerPreferencesUpdate,
  now: number,
): Promise<OwnerProfile> => {
  const current = await getProfileRow(db);
  await db.run(
    `UPDATE bot_profile
        SET owner_display_name = ?, font_scale = ?, updated_at = ?
      WHERE id = 1`,
    update.display_name ?? current.owner_display_name,
    update.font_scale ?? current.font_scale,
    now,
  );
  return getOwnerProfile(db);
};

/* app_config helpers (single-user key-value + optional encrypted flag) */

export const getConfigRow = async (
  db: SqliteExecutor,
  key: string,
): Promise<{ key: string; value_json: string; encrypted: number; updated_at: number } | null> =>
  (await db.get<{ key: string; value_json: string; encrypted: number; updated_at: number }>(
    `SELECT key, value_json, encrypted, updated_at FROM app_config WHERE key = ?`,
    key,
  )) ?? null;

export const setConfig = async (
  db: SqliteExecutor,
  key: string,
  valueJson: string,
  encrypted: boolean,
  now: number,
): Promise<void> => {
  await db.run(
    `INSERT INTO app_config (key, value_json, encrypted, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value_json = excluded.value_json,
       encrypted = excluded.encrypted,
       updated_at = excluded.updated_at`,
    key,
    valueJson,
    encrypted ? 1 : 0,
    now,
  );
};

export const compareAndSetConfig = async (
  db: SqliteExecutor,
  key: string,
  expectedRaw: string | null,
  nextRaw: string,
  encrypted: boolean,
  now: number,
): Promise<boolean> => {
  if (expectedRaw === null) {
    const changed = await db.runCounted(
      `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
       VALUES (?, ?, ?, ?)`,
      key,
      nextRaw,
      encrypted ? 1 : 0,
      now,
    );
    return changed > 0;
  }
  const changed = await db.runCounted(
    `UPDATE app_config SET value_json = ?, encrypted = ?, updated_at = ?
      WHERE key = ? AND value_json = ?`,
    nextRaw,
    encrypted ? 1 : 0,
    now,
    key,
    expectedRaw,
  );
  return changed > 0;
};

export const deleteConfig = async (db: SqliteExecutor, key: string): Promise<void> => {
  await db.run(`DELETE FROM app_config WHERE key = ?`, key);
};

/* Convenience string/number accessors backed by app_config */

export const getSetting = async (db: SqliteExecutor, key: string): Promise<string | null> => {
  const row = await getConfigRow(db, key);
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    if (typeof parsed === "string") return parsed;
    if (typeof parsed === "number" || typeof parsed === "boolean") return String(parsed);
    return row.value_json;
  } catch {
    return row.value_json;
  }
};

export const getSettingNumber = async (
  db: SqliteExecutor,
  key: string,
  fallback = 0,
): Promise<number> => {
  const raw = await getSetting(db, key);
  if (raw === null) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
};

export const setSetting = async (
  db: SqliteExecutor,
  key: string,
  value: string | number | boolean,
  now: number,
): Promise<void> => {
  await setConfig(db, key, JSON.stringify(value), false, now);
};

export const deleteSetting = deleteConfig;

export const getSessionVersion = async (db: SqliteExecutor): Promise<number> => {
  const val = await getSettingNumber(db, "session_version", 1);
  return Math.max(1, Math.floor(val));
};

export const bumpSessionVersion = async (db: SqliteExecutor, now: number): Promise<number> => {
  const next = (await getSessionVersion(db)) + 1;
  await setSetting(db, "session_version", next, now);
  return next;
};
