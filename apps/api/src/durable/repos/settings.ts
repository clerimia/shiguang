import type {
  AvatarRef,
  Bot,
  BotUpdate,
  OnboardingStatus,
  OwnerPreferencesUpdate,
  OwnerProfile,
} from "@shiguang/shared";
import { AVATAR_PRESET_IDS, toIso } from "@shiguang/shared";
import { badRequest } from "../../lib/errors";
import type { SqliteExecutor } from "../sqlite";

export const avatarUrlForUpload = (r2Key: string): string => `/api/media/${r2Key}`;

interface BotProfileRow {
  id: number;
  name: string;
  avatar_url: string | null;
  avatar_kind: "preset" | "upload" | null;
  avatar_id: string | null;
  owner_display_name: string;
  font_scale: "normal" | "large";
  briefing_time: string;
  evening_briefing_time: string;
  timezone: string;
  created_at: number;
  updated_at: number;
}

const mapAvatar = (row: BotProfileRow): { avatar: AvatarRef | null; avatar_url: string | null } => {
  if (row.avatar_kind === "preset" && row.avatar_id) {
    return {
      avatar: { kind: "preset", id: row.avatar_id },
      avatar_url: null,
    };
  }
  if (row.avatar_kind === "upload" && row.avatar_id) {
    return {
      avatar: { kind: "upload", id: row.avatar_id },
      avatar_url: row.avatar_url,
    };
  }
  return {
    avatar: null,
    avatar_url: null,
  };
};

const mapBot = (row: BotProfileRow): Bot => {
  const { avatar, avatar_url } = mapAvatar(row);
  return {
    name: row.name,
    avatar_url,
    avatar,
    briefing_time: row.briefing_time,
    evening_briefing_time: row.evening_briefing_time || "21:00",
    timezone: row.timezone || "Asia/Shanghai",
    created_at: toIso(row.created_at)!,
    updated_at: toIso(row.updated_at)!,
  };
};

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

const resolveAvatarColumnValues = async (
  db: SqliteExecutor,
  current: BotProfileRow,
  avatar: AvatarRef | null | undefined,
): Promise<{
  avatar_kind: "preset" | "upload" | null;
  avatar_id: string | null;
  avatar_url: string | null;
}> => {
  if (avatar === undefined) {
    return {
      avatar_kind: current.avatar_kind,
      avatar_id: current.avatar_id,
      avatar_url: current.avatar_url,
    };
  }
  if (avatar === null) {
    return { avatar_kind: null, avatar_id: null, avatar_url: null };
  }
  if (avatar.kind === "preset") {
    if (!(AVATAR_PRESET_IDS as readonly string[]).includes(avatar.id)) {
      throw badRequest("无效的预设头像");
    }
    return { avatar_kind: "preset", avatar_id: avatar.id, avatar_url: null };
  }
  const upload = await db.get<{ r2_key: string }>(
    `SELECT r2_key FROM avatar_uploads WHERE id = ?`,
    avatar.id,
  );
  if (!upload) {
    throw badRequest("头像上传记录不存在");
  }
  return {
    avatar_kind: "upload",
    avatar_id: avatar.id,
    avatar_url: avatarUrlForUpload(upload.r2_key),
  };
};

export const getBotProfile = async (db: SqliteExecutor): Promise<Bot> => {
  const row = await getProfileRow(db);
  if (row.avatar_kind === "upload" && row.avatar_id && !row.avatar_url) {
    const upload = await db.get<{ r2_key: string }>(
      `SELECT r2_key FROM avatar_uploads WHERE id = ?`,
      row.avatar_id,
    );
    if (upload) {
      return mapBot({ ...row, avatar_url: avatarUrlForUpload(upload.r2_key) });
    }
  }
  return mapBot(row);
};

export const getOwnerProfile = async (db: SqliteExecutor): Promise<OwnerProfile> =>
  mapOwner(await getProfileRow(db));

export const updateBotProfile = async (
  db: SqliteExecutor,
  update: BotUpdate,
  now: number,
): Promise<Bot> => {
  const current = await getProfileRow(db);
  const avatarCols = await resolveAvatarColumnValues(db, current, update.avatar);
  await db.run(
    `UPDATE bot_profile
        SET name = ?, avatar_url = ?, avatar_kind = ?, avatar_id = ?,
            briefing_time = ?, evening_briefing_time = ?, timezone = ?, updated_at = ?
      WHERE id = 1`,
    update.name ?? current.name,
    avatarCols.avatar_url,
    avatarCols.avatar_kind,
    avatarCols.avatar_id,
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

/* Onboarding state (single-record atomic transitions from pending) */

export const ONBOARDING_STATE_KEY = "onboarding_state";

export interface OnboardingState {
  status: OnboardingStatus;
  welcome_decision?: "claimed" | "suppressed";
  updated_at: number;
}

const parseOnboardingState = (raw: string, fallbackUpdatedAt: number): OnboardingState => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("onboarding_state 配置格式无效");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("onboarding_state 配置格式无效");
  }
  const obj = parsed as { status?: unknown; welcome_decision?: unknown; updated_at?: unknown };
  if (obj.status !== "pending" && obj.status !== "completed" && obj.status !== "skipped") {
    throw new Error("onboarding_state 状态无效");
  }
  if (
    obj.welcome_decision !== undefined &&
    obj.welcome_decision !== "claimed" &&
    obj.welcome_decision !== "suppressed"
  ) {
    throw new Error("onboarding_state welcome_decision 无效");
  }
  const updatedAt =
    typeof obj.updated_at === "number" && Number.isFinite(obj.updated_at)
      ? obj.updated_at
      : fallbackUpdatedAt;
  return obj.welcome_decision !== undefined
    ? { status: obj.status, welcome_decision: obj.welcome_decision, updated_at: updatedAt }
    : { status: obj.status, updated_at: updatedAt };
};

export const getOnboardingState = async (db: SqliteExecutor): Promise<OnboardingState> => {
  const row = await getConfigRow(db, ONBOARDING_STATE_KEY);
  if (!row) {
    return { status: "pending", updated_at: 0 };
  }
  return parseOnboardingState(row.value_json, row.updated_at);
};

export const transitionOnboardingState = async (
  db: SqliteExecutor,
  nextStatus: "completed" | "skipped",
  welcomeDecision: "claimed" | "suppressed",
  now: number,
): Promise<{ transitioned: boolean; state: OnboardingState }> => {
  if (nextStatus === "skipped" && welcomeDecision === "claimed") {
    throw badRequest("跳过初见不能领取欢迎消息");
  }
  const nextState: OnboardingState = {
    status: nextStatus,
    welcome_decision: welcomeDecision,
    updated_at: now,
  };
  const nextJson = JSON.stringify(nextState);
  const inserted = await db.runCounted(
    `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
     VALUES (?, ?, 0, ?)`,
    ONBOARDING_STATE_KEY,
    nextJson,
    now,
  );
  if (inserted === 1) {
    return { transitioned: true, state: nextState };
  }
  const updated = await db.runCounted(
    `UPDATE app_config
        SET value_json = ?, encrypted = 0, updated_at = ?
      WHERE key = ? AND json_extract(value_json, '$.status') = 'pending'`,
    nextJson,
    now,
    ONBOARDING_STATE_KEY,
  );
  if (updated === 1) {
    return { transitioned: true, state: nextState };
  }
  return { transitioned: false, state: await getOnboardingState(db) };
};

export const isOnboardingPending = async (db: SqliteExecutor): Promise<boolean> =>
  (await getOnboardingState(db)).status === "pending";
