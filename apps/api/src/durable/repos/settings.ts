import type { Companion, CompanionUpdate } from "@shiguang/shared";
import { toIso } from "@shiguang/shared";
import type { SqliteExecutor } from "../sqlite";

interface CompanionRow {
  id: number;
  name: string;
  avatar_url: string | null;
  focus_areas_json: string;
  quiet_mode: number;
  briefing_time: string;
  created_at: number;
  updated_at: number;
}

const mapCompanion = (row: CompanionRow): Companion => ({
  name: row.name,
  avatar_url: row.avatar_url,
  focus_areas: (() => {
    try {
      return JSON.parse(row.focus_areas_json) as string[];
    } catch {
      return [];
    }
  })(),
  quiet_mode: row.quiet_mode === 1,
  briefing_time: row.briefing_time,
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

export const getCompanion = async (db: SqliteExecutor): Promise<Companion> => {
  const row = await db.get<CompanionRow>(`SELECT * FROM companion WHERE id = 1`);
  if (!row) throw new Error("companion 尚未初始化");
  return mapCompanion(row);
};

export const updateCompanion = async (
  db: SqliteExecutor,
  update: CompanionUpdate,
  now: number,
): Promise<Companion> => {
  const current = await getCompanion(db);
  await db.run(
    `UPDATE companion
        SET name = ?, avatar_url = ?, focus_areas_json = ?, quiet_mode = ?, briefing_time = ?, updated_at = ?
      WHERE id = 1`,
    update.name ?? current.name,
    update.avatar_url !== undefined ? update.avatar_url : current.avatar_url,
    JSON.stringify(update.focus_areas ?? current.focus_areas),
    (update.quiet_mode ?? current.quiet_mode) ? 1 : 0,
    update.briefing_time ?? current.briefing_time,
    now,
  );
  return getCompanion(db);
};

export const getSetting = async (db: SqliteExecutor, key: string): Promise<string | null> => {
  const row = await db.get<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, key);
  return row?.value ?? null;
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
  value: string | number,
  now: number,
): Promise<void> => {
  await db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    String(value),
    now,
  );
};

export const deleteSetting = async (db: SqliteExecutor, key: string): Promise<void> => {
  await db.run(`DELETE FROM settings WHERE key = ?`, key);
};
