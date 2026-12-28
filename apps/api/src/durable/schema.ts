import { nextRunAt } from "../lib/cron";
import { DEFAULT_MEMORY_MD, DEFAULT_PROFILE_MD, DEFAULT_SOUL_MD } from "../services/profile";
import {
  applyBusinessMigrations,
  BUSINESS_SCHEMA_TABLE,
  CURRENT_BUSINESS_SCHEMA_VERSION,
  readBusinessSchemaVersion,
  SHIGUANG_MIGRATIONS,
} from "./migrations";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

export {
  BUSINESS_SCHEMA_TABLE,
  CURRENT_BUSINESS_SCHEMA_VERSION,
  DEFAULT_MEMORY_MD,
  DEFAULT_PROFILE_MD,
  DEFAULT_SOUL_MD,
  readBusinessSchemaVersion,
  SHIGUANG_MIGRATIONS,
};

export const SYSTEM_RHYTHM_SPECS = [
  {
    id: "sys_morning_briefing",
    triggerId: "trg_sys_morning_briefing",
    title: "早间简报",
    prompt: "生成今日早间简报。",
    source: "briefing_schedule",
    defaultCron: "30 7 * * *",
    misfireGraceMs: 6 * 60 * 60_000,
  },
  {
    id: "sys_evening_briefing",
    triggerId: "trg_sys_evening_briefing",
    title: "晚间简报",
    prompt: "生成今日晚间简报。",
    source: "briefing_schedule",
    defaultCron: "0 21 * * *",
    misfireGraceMs: 4 * 60 * 60_000,
  },
  {
    id: "sys_companion_diary",
    triggerId: "trg_sys_companion_diary",
    title: "陪伴日记",
    prompt: "撰写今日陪伴日记。",
    source: "briefing_schedule",
    defaultCron: "30 22 * * *",
    misfireGraceMs: 4 * 60 * 60_000,
  },
  {
    id: "sys_dreaming",
    triggerId: "trg_sys_dreaming",
    title: "Dreaming 记忆整理",
    prompt: "执行夜间 Dreaming 记忆增量整理。",
    source: "dreaming_schedule",
    defaultCron: "0 3 * * *",
    misfireGraceMs: 6 * 60 * 60_000,
  },
] as const;

export const cronForTime = (time: string, fallbackHour = 7, fallbackMinute = 30): string => {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  const hour = match ? Number(match[1]) : fallbackHour;
  const minute = match ? Number(match[2]) : fallbackMinute;
  return `${minute} ${hour} * * *`;
};

export const initializeSchema = async (db: SqliteDatabase): Promise<void> => {
  await applyBusinessMigrations(db, SHIGUANG_MIGRATIONS, { table: BUSINESS_SCHEMA_TABLE });
};

const isFtsVirtual = async (db: SqliteExecutor, name: string): Promise<boolean> => {
  const row = await db.get<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    name,
  );
  return Boolean(row?.sql?.toUpperCase().includes("VIRTUAL TABLE"));
};

export const isMomentFtsVirtual = (db: SqliteExecutor) => isFtsVirtual(db, "moment_fts");
export const isMemoryFtsVirtual = (db: SqliteExecutor) => isFtsVirtual(db, "memory_fts");

export const seedSystemRhythms = async (db: SqliteExecutor, now: number): Promise<void> => {
  const bot = await db.get<{
    briefing_time: string;
    evening_briefing_time: string;
    timezone: string;
  }>(`SELECT briefing_time, evening_briefing_time, timezone FROM bot_profile WHERE id = 1`);
  const timezone = bot?.timezone?.trim() || "Asia/Shanghai";

  const cronById: Record<string, string> = {
    sys_morning_briefing: cronForTime(bot?.briefing_time ?? "07:30", 7, 30),
    sys_evening_briefing: cronForTime(bot?.evening_briefing_time ?? "21:00", 21, 0),
  };
  const timeById: Record<string, string[]> = {
    sys_morning_briefing: [bot?.briefing_time || "07:30"],
    sys_evening_briefing: [bot?.evening_briefing_time || "21:00"],
    sys_companion_diary: ["22:30"],
    sys_dreaming: ["03:00"],
  };

  for (const spec of SYSTEM_RHYTHM_SPECS) {
    const cronExpr = cronById[spec.id] ?? spec.defaultCron;
    const times = timeById[spec.id] ?? [];
    const nextFire = nextRunAt(cronExpr, new Date(now), timezone);

    await db.run(
      `INSERT OR IGNORE INTO tasks
        (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel,
         effort, is_system, expected_outputs_json, crons_json, times_json, timezone,
         schedule_status, once, next_run_at, created_at, updated_at)
       VALUES (?, 'routine', ?, ?, 'scheduled', ?, 'web', 'web', 'web',
         'medium', 1, '[]', ?, ?, ?, 'active', 0, ?, ?, ?)`,
      spec.id,
      spec.title,
      spec.prompt,
      spec.source,
      JSON.stringify([cronExpr]),
      JSON.stringify(times),
      timezone,
      nextFire,
      now,
      now,
    );
    await db.run(
      `INSERT OR IGNORE INTO task_triggers
        (id, task_id, trigger_kind, cron_expr, fire_at, timezone, target_channel,
         enabled, overlap_policy, misfire_grace_ms, next_fire_at, last_fired_at, created_at, updated_at)
       VALUES (?, ?, 'cron', ?, NULL, ?, 'web', 1, 'skip', ?, ?, NULL, ?, ?)`,
      spec.triggerId,
      spec.id,
      cronExpr,
      timezone,
      spec.misfireGraceMs,
      nextFire,
      now,
      now,
    );
  }
};

const runSeedStatements = async (db: SqliteExecutor, now: number): Promise<void> => {
  await db.run(
    `INSERT OR IGNORE INTO bot_profile (id, created_at, updated_at) VALUES (1, ?, ?)`,
    now,
    now,
  );
  await db.run(
    `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
     VALUES ('session_version', '1', 0, ?)`,
    now,
  );
  await db.run(
    `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
     VALUES ('onboarding_status', '"pending"', 0, ?)`,
    now,
  );

  await seedSystemRhythms(db, now);

  const memorySeeds = [
    ["PROFILE.md", "PROFILE", DEFAULT_PROFILE_MD],
    ["MEMORY.md", "记忆索引", DEFAULT_MEMORY_MD],
    ["SOUL.md", "SOUL", DEFAULT_SOUL_MD],
  ] as const;
  for (const [path, title, contentMd] of memorySeeds) {
    await db.run(
      `INSERT OR IGNORE INTO memory_files (path, title, content_md, updated_by, is_core, updated_at)
       VALUES (?, ?, ?, 'system', 1, ?)`,
      path,
      title,
      contentMd,
      now,
    );
    await db.run(
      `INSERT INTO memory_fts (path, title, content)
       SELECT path, title, content_md FROM memory_files
        WHERE path = ? AND NOT EXISTS (SELECT 1 FROM memory_fts WHERE path = ?)`,
      path,
      path,
    );
  }
};

export const seedDatabase = async (
  db: SqliteExecutor | SqliteDatabase,
  now: number,
): Promise<void> => {
  if ("transaction" in db && typeof db.transaction === "function") {
    await db.transaction((tx) => runSeedStatements(tx, now));
    return;
  }
  await runSeedStatements(db, now);
};
