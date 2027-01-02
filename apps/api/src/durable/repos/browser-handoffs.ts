import type { BrowserHandoffStatus } from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";

export const BROWSER_HANDOFF_PREFIX = "browser_handoff:";
export const BROWSER_HANDOFF_TTL_MS = 30 * 60_000;

/**
 * Fixed metadata persisted for browser human takeover parked runs.
 * NEVER stores pixels, keystrokes, URLs, cookies, or credentials.
 */
export interface BrowserHandoffRecord {
  id: string;
  node_id: string;
  node_name: string;
  space_id: 1 | 2;
  session_id: string;
  task_id: string | null;
  run_id: string | null;
  tool_task_id: number | null;
  can_view: boolean;
  can_release: boolean;
  status: BrowserHandoffStatus;
  expires_at: number;
  created_at: number;
  resolved_at: number | null;
  resume_pending?: boolean;
}

export interface HandoffConfig {
  getConfigRow(db: SqliteExecutor, key: string): Promise<{ value_json: string } | null>;
  compareAndSetConfig(
    db: SqliteExecutor,
    key: string,
    expectedRaw: string,
    nextRaw: string,
    encrypted: false,
    now: number,
  ): Promise<boolean>;
}

export interface HandoffPorts {
  config: HandoffConfig;
  syncBrowserHandoffPart(
    tx: SqliteExecutor,
    id: string,
    status: BrowserHandoffDecision,
  ): Promise<void>;
}

const configKey = (id: string) => `${BROWSER_HANDOFF_PREFIX}${id}`;

const parseRecord = (raw: string | null): BrowserHandoffRecord | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as BrowserHandoffRecord;
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.node_id !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

export const createBrowserHandoffIfAbsent = async (
  db: SqliteExecutor,
  input: Omit<BrowserHandoffRecord, "status" | "created_at" | "resolved_at">,
  now: number,
): Promise<boolean> => {
  const record: BrowserHandoffRecord = {
    ...input,
    status: "waiting",
    created_at: now,
    resolved_at: null,
  };
  const changed = await db.runCounted(
    `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
     VALUES (?, ?, 0, ?)`,
    configKey(record.id),
    JSON.stringify(record),
    now,
  );
  return changed > 0;
};

export const getBrowserHandoff = async (
  config: Pick<HandoffConfig, "getConfigRow">,
  db: SqliteExecutor,
  id: string,
): Promise<BrowserHandoffRecord | null> => {
  const row = await config.getConfigRow(db, configKey(id));
  return row ? parseRecord(row.value_json) : null;
};

const listAllHandoffs = async (db: SqliteExecutor): Promise<BrowserHandoffRecord[]> => {
  const rows = await db.all<{ value_json: string }>(
    `SELECT value_json FROM app_config WHERE key LIKE ?`,
    `${BROWSER_HANDOFF_PREFIX}%`,
  );
  const items: BrowserHandoffRecord[] = [];
  for (const row of rows) {
    const parsed = parseRecord(row.value_json);
    if (parsed) items.push(parsed);
  }
  return items;
};

export const pendingBrowserResumes = async (db: SqliteExecutor) =>
  (await listAllHandoffs(db)).filter((h) => h.status === "released" && h.resume_pending);

export const acknowledgeBrowserResume = async (
  config: HandoffConfig,
  db: SqliteExecutor,
  id: string,
  now: number,
) => {
  const row = await config.getConfigRow(db, configKey(id));
  const current = row && parseRecord(row.value_json);
  if (!row || !current?.resume_pending || current.status !== "released") return;
  await config.compareAndSetConfig(
    db,
    configKey(id),
    row.value_json,
    JSON.stringify({ ...current, resume_pending: false }),
    false,
    now,
  );
};

export const listWaitingBrowserHandoffsForNode = async (
  db: SqliteExecutor,
  nodeId: string,
): Promise<BrowserHandoffRecord[]> =>
  (await listAllHandoffs(db)).filter((h) => h.status === "waiting" && h.node_id === nodeId);

export const listWaitingBrowserHandoffsForSession = async (
  db: SqliteExecutor,
  sessionId: string,
): Promise<BrowserHandoffRecord[]> =>
  (await listAllHandoffs(db)).filter(
    (h) =>
      h.status === "waiting" &&
      (h.session_id === sessionId || h.task_id === sessionId || h.run_id === sessionId),
  );

export const dueBrowserHandoffs = async (
  db: SqliteExecutor,
  now: number,
): Promise<BrowserHandoffRecord[]> =>
  (await listAllHandoffs(db)).filter((h) => h.status === "waiting" && h.expires_at <= now);

export const nextBrowserHandoffExpiryAt = async (db: SqliteExecutor): Promise<number | null> => {
  const waiting = (await listAllHandoffs(db)).filter((h) => h.status === "waiting");
  if (waiting.length === 0) return null;
  return Math.min(...waiting.map((h) => h.expires_at));
};

export type BrowserHandoffDecision = Exclude<BrowserHandoffStatus, "waiting">;

/** Only the first transition out of `waiting` wins (prevents duplicate resume/cancel races). */
export const settleBrowserHandoff = (
  { config, syncBrowserHandoffPart }: HandoffPorts,
  db: SqliteDatabase,
  id: string,
  status: BrowserHandoffDecision,
  now: number,
): Promise<{ changed: boolean; record: BrowserHandoffRecord | null }> =>
  db.transaction(async (tx) => {
    const row = await config.getConfigRow(tx, configKey(id));
    if (!row) return { changed: false, record: null };
    const current = parseRecord(row.value_json);
    if (!current) return { changed: false, record: null };
    if (current.status !== "waiting") return { changed: false, record: current };
    const next: BrowserHandoffRecord = {
      ...current,
      status,
      resolved_at: now,
      ...(status === "released" && current.tool_task_id !== null ? { resume_pending: true } : {}),
    };
    const changed = await config.compareAndSetConfig(
      tx,
      configKey(id),
      row.value_json,
      JSON.stringify(next),
      false,
      now,
    );
    if (!changed) {
      const latest = await getBrowserHandoff(config, tx, id);
      return { changed: false, record: latest };
    }
    await syncBrowserHandoffPart(tx, id, status);
    return { changed: true, record: next };
  });
