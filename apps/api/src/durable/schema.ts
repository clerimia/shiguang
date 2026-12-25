import type { SqliteExecutor } from "./sqlite";
import { nextRunAt } from "../lib/cron";

/**
 * ShiGuang single-user Durable Object SQLite Schema.
 *
 * v3 (RFC-0004): Multi-channel root sessions (`channel_roots`), unified
 * `task_triggers` (replacing legacy `timers` and `tasks.crons_json`),
 * extended `tasks` & rebuilt `task_runs` with idempotent `dedupe_key` and
 * `skipped` status, and 4 protected system rhythm tasks.
 *
 * v5: Chrono-inspired Stream (`stream_threads`, `stream_attachments`,
 * `stream_tags`, `stream_entry_tags`, `happened_at`, `pinned`, `thread_id`,
 * `client_event_id`) with lossless migration from legacy `image_r2_key` and
 * `root_id` replies.
 */
export const SCHEMA_VERSION = 5;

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

const V1_STATEMENTS: readonly string[] = [
  /* ---------------------------------------------------------------- */
  /* Bot profile & encrypted single-user app config                    */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS bot_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT,
    owner_display_name TEXT NOT NULL DEFAULT '我',
    font_scale TEXT NOT NULL DEFAULT 'normal' CHECK (font_scale IN ('normal','large')),
    focus_areas_json TEXT NOT NULL DEFAULT '[]',
    quiet_mode INTEGER NOT NULL DEFAULT 1,
    briefing_time TEXT NOT NULL DEFAULT '07:30',
    evening_briefing_time TEXT NOT NULL DEFAULT '21:00',
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    encrypted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,

  /* ---------------------------------------------------------------- */
  /* Layer 1: Stream (拾光 — pure recording, zero AI pollution)        */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS stream_entries (
    id TEXT PRIMARY KEY,
    root_id TEXT REFERENCES stream_entries(id),
    content TEXT NOT NULL DEFAULT '',
    image_r2_key TEXT,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_stream_root ON stream_entries(root_id, deleted_at, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_stream_created ON stream_entries(root_id, deleted_at, created_at DESC)`,

  /* ---------------------------------------------------------------- */
  /* Unified Tasks & TaskRuns (one-off + scheduled Routine)            */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('one_off','routine')),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('scheduled','queued','running','waiting','done','failed','cancelled')),
    source TEXT NOT NULL DEFAULT 'user_request'
      CHECK (source IN ('user_request','agent_delegation','routine_schedule','follow_up_timer','briefing_schedule','dreaming_schedule')),
    source_channel TEXT NOT NULL DEFAULT 'web' CHECK (source_channel IN ('web','feishu')),
    crons_json TEXT NOT NULL DEFAULT '[]',
    times_json TEXT NOT NULL DEFAULT '[]',
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    schedule_status TEXT CHECK (schedule_status IS NULL OR schedule_status IN ('active','paused','ended')),
    once INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    latest_run_id TEXT,
    latest_conclusion_json TEXT,
    turn_id TEXT,
    origin_message_id TEXT,
    source_stream_ids_json TEXT NOT NULL DEFAULT '[]',
    source_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
    completed_at INTEGER,
    seen_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_kind_created ON tasks(kind, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_next_run ON tasks(schedule_status, next_run_at) WHERE next_run_at IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_kind TEXT NOT NULL DEFAULT 'task'
      CHECK (session_kind IN ('main_chat','task','routine_setup','dreaming')),
    conversation_id INTEGER,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued','running','waiting','done','failed','cancelled')),
    trigger_type TEXT NOT NULL DEFAULT 'system',
    trigger_source TEXT NOT NULL DEFAULT 'manual',
    source_channel TEXT NOT NULL DEFAULT 'web' CHECK (source_channel IN ('web','feishu')),
    turn_id TEXT,
    origin_message_id TEXT,
    conclusion_json TEXT,
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    seen_at INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_conv ON task_runs(conversation_id) WHERE conversation_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status, updated_at DESC)`,

  `CREATE TABLE IF NOT EXISTS timers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('follow_up','schedule')),
    task_id TEXT,
    run_id TEXT,
    due_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled')),
    note TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_timers_due ON timers(status, due_at)`,

  /* ---------------------------------------------------------------- */
  /* Artifacts & immutable ArtifactRevisions (explicit atomic publish) */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('document','code','data','file')),
    mime_type TEXT NOT NULL DEFAULT 'text/markdown',
    language TEXT,
    current_version INTEGER NOT NULL DEFAULT 1,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    run_id TEXT,
    source_machine_path TEXT,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_type_created ON artifacts(deleted_at, type, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id, created_at DESC) WHERE task_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS artifact_revisions (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    content_text TEXT,
    r2_key TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    change_note TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    run_id TEXT,
    source_machine_path TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, version)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_revisions_artifact ON artifact_revisions(artifact_id, version DESC)`,

  /* ---------------------------------------------------------------- */
  /* Layer 2 & 3: Filesystem-like Memory & Dreaming                    */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS memory_files (
    path TEXT PRIMARY KEY,
    folder TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    content_md TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL DEFAULT 'agent',
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_files_folder ON memory_files(folder, path)`,

  `CREATE TABLE IF NOT EXISTS memory_folders (
    name TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS memory_revisions (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    prev_md TEXT,
    next_md TEXT,
    source_run_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_revisions_file ON memory_revisions(file_path, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memory_revisions_run ON memory_revisions(source_run_id, created_at)`,

  `CREATE TABLE IF NOT EXISTS memory_references (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    source_run_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_refs_path ON memory_references(file_path, created_at DESC)`,

  /* ---------------------------------------------------------------- */
  /* Outbox (user-facing timeline, decoupled from pi_* context)        */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    target_channel TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'web' CHECK (channel IN ('web','feishu')),
    parts_json TEXT NOT NULL DEFAULT '[]',
    turn_id TEXT NOT NULL,
    trigger_type TEXT NOT NULL DEFAULT 'system',
    trigger_source TEXT NOT NULL DEFAULT 'system',
    origin_message_id TEXT,
    is_final INTEGER NOT NULL DEFAULT 1,
    notified INTEGER NOT NULL DEFAULT 0,
    dispatch_status TEXT NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN ('pending','sent')),
    run_answer_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_channel ON outbox(target_channel, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_notified ON outbox(notified, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_run_answer ON outbox(run_answer_id) WHERE run_answer_id IS NOT NULL`,

  /* ---------------------------------------------------------------- */
  /* Generic HITL Approvals (VPS Machine & restricted MCP tools)       */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    task_id TEXT,
    run_id TEXT,
    tool_task_id INTEGER,
    tool_name TEXT NOT NULL,
    tool_call_id TEXT NOT NULL DEFAULT '',
    action_summary TEXT NOT NULL DEFAULT '',
    risk_level TEXT NOT NULL DEFAULT 'high' CHECK (risk_level IN ('low','medium','high','critical')),
    params_json TEXT NOT NULL DEFAULT '{}',
    editable_fields_json TEXT NOT NULL DEFAULT '[]',
    edited_params_json TEXT,
    execution_result_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','approved','rejected','expired')),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_approvals_status_expires ON approvals(status, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_approvals_session ON approvals(session_id, status)`,

  /* ---------------------------------------------------------------- */
  /* Daily Briefings (morning / evening) & Companion Diaries           */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS daily_briefings (
    date TEXT NOT NULL,
    period TEXT NOT NULL DEFAULT 'morning' CHECK (period IN ('morning','evening')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    sections_json TEXT NOT NULL DEFAULT '[]',
    highlights_json TEXT NOT NULL DEFAULT '[]',
    pending_reminders_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (date, period)
  )`,

  `CREATE TABLE IF NOT EXISTS companion_diaries (
    date TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    content_md TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  /* ---------------------------------------------------------------- */
  /* Observability, Usage & Web Push                                   */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS run_traces (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    task_id TEXT,
    run_id TEXT,
    trigger_source TEXT NOT NULL,
    batched_event_count INTEGER NOT NULL DEFAULT 0,
    steps_count INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    outcome TEXT NOT NULL CHECK (outcome IN ('sent','silent','deferred','failed')),
    production_kind TEXT CHECK (production_kind IS NULL OR production_kind IN ('success','partial','degraded','failed')),
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_run_traces_created ON run_traces(created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS usage_logs (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(run_id, request_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_logs_created ON usage_logs(created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  /* ---------------------------------------------------------------- */
  /* Channels (Feishu DM dedup & delivery)                             */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS channel_events (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL CHECK (channel IN ('web','feishu')),
    external_event_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
    chat_id TEXT,
    sender_id TEXT,
    message_id TEXT,
    outbox_id TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'received'
      CHECK (status IN ('received','processed','sent','failed')),
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(channel, external_event_id, direction)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_channel_events_created ON channel_events(channel, created_at DESC)`,

  /* ---------------------------------------------------------------- */
  /* Capabilities: MCP Servers & Personal Linux VPS Machine Nodes      */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    transport TEXT NOT NULL DEFAULT 'streamable_http' CHECK (transport IN ('streamable_http','sse')),
    enabled INTEGER NOT NULL DEFAULT 1,
    require_approval INTEGER NOT NULL DEFAULT 1,
    allowed_tools_json TEXT NOT NULL DEFAULT '[]',
    auth_header_enc TEXT,
    last_checked_at INTEGER,
    last_status TEXT NOT NULL DEFAULT 'unknown' CHECK (last_status IN ('unknown','ok','error')),
    last_error TEXT,
    tools_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS machine_nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT 'My VPS',
    enabled INTEGER NOT NULL DEFAULT 1,
    token_hash TEXT NOT NULL,
    token_enc TEXT,
    workspace_root TEXT NOT NULL DEFAULT '/opt/shiguang-machine/workspace',
    status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('offline','online','connecting','error')),
    hostname TEXT,
    platform TEXT,
    node_version TEXT,
    uptime_sec INTEGER,
    disk_free_mb INTEGER,
    last_heartbeat_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

/* FTS5 virtual tables with safe plain-table fallback when trigram is unavailable */
const STREAM_FTS_VIRTUAL = `CREATE VIRTUAL TABLE IF NOT EXISTS stream_fts USING fts5(
  entry_id UNINDEXED,
  content,
  tokenize = 'trigram'
)`;

const STREAM_FTS_PLAIN = `CREATE TABLE IF NOT EXISTS stream_fts (
  entry_id TEXT PRIMARY KEY,
  content TEXT NOT NULL
)`;

const MEMORY_FTS_VIRTUAL = `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  path UNINDEXED,
  title,
  content,
  tokenize = 'trigram'
)`;

const MEMORY_FTS_PLAIN = `CREATE TABLE IF NOT EXISTS memory_fts (
  path TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL
)`;

const V3_CHANNEL_ROOTS_DDL = `CREATE TABLE IF NOT EXISTS channel_roots (
  channel TEXT PRIMARY KEY CHECK (channel IN ('web','feishu')),
  conversation_id INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const V3_TASK_TRIGGERS_DDL = `CREATE TABLE IF NOT EXISTS task_triggers (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('once','cron')),
  cron_expr TEXT,
  fire_at INTEGER,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  target_channel TEXT NOT NULL DEFAULT 'web' CHECK (target_channel IN ('web','feishu')),
  enabled INTEGER NOT NULL DEFAULT 1,
  overlap_policy TEXT NOT NULL DEFAULT 'skip'
    CHECK (overlap_policy IN ('skip','cancel_previous','allow')),
  misfire_grace_ms INTEGER NOT NULL DEFAULT 1800000,
  next_fire_at INTEGER,
  last_fired_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const V3_TASK_TRIGGERS_IDX = `CREATE INDEX IF NOT EXISTS idx_task_triggers_due
  ON task_triggers(enabled, next_fire_at) WHERE enabled = 1 AND next_fire_at IS NOT NULL`;

const V3_TASK_RUNS_DDL = (tableName: string) => `CREATE TABLE IF NOT EXISTS ${tableName} (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  trigger_id TEXT,
  dedupe_key TEXT,
  session_kind TEXT NOT NULL DEFAULT 'task'
    CHECK (session_kind IN ('channel_root','task','dreaming')),
  conversation_id INTEGER,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','waiting','done','failed','cancelled','skipped')),
  trigger_type TEXT NOT NULL DEFAULT 'system',
  trigger_source TEXT NOT NULL DEFAULT 'manual',
  source_channel TEXT NOT NULL DEFAULT 'web' CHECK (source_channel IN ('web','feishu')),
  target_channel TEXT NOT NULL DEFAULT 'web' CHECK (target_channel IN ('web','feishu')),
  planned_at INTEGER,
  skip_reason TEXT,
  notified INTEGER NOT NULL DEFAULT 0,
  callback_delivered INTEGER NOT NULL DEFAULT 0,
  turn_id TEXT,
  origin_message_id TEXT,
  conclusion_json TEXT,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  seen_at INTEGER,
  updated_at INTEGER NOT NULL
)`;

const V3_TASK_RUNS_INDEXES: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_conv ON task_runs(conversation_id) WHERE conversation_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status, updated_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_task_runs_dedupe ON task_runs(dedupe_key) WHERE dedupe_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_queued ON task_runs(status, planned_at, started_at) WHERE status = 'queued'`,
];

const createFtsWithFallback = async (
  db: SqliteExecutor,
  label: string,
  virtualDdl: string,
  plainDdl: string,
): Promise<void> => {
  try {
    await db.exec(virtualDdl);
  } catch (error) {
    console.warn(`[shiguang] FTS5 unavailable for ${label}, falling back to plain table`, error);
    await db.exec(plainDdl);
  }
};

const tableExists = async (db: SqliteExecutor, name: string): Promise<boolean> => {
  const row = await db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    name,
  );
  return Boolean(row);
};

const ensureColumn = async (
  db: SqliteExecutor,
  table: string,
  column: string,
  definition: string,
): Promise<void> => {
  const info = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!info.some((col) => col.name === column)) {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
};

const rebuildTaskRunsV3 = async (db: SqliteExecutor): Promise<void> => {
  const hasRuns = await tableExists(db, "task_runs");
  const hasStaging = await tableExists(db, "task_runs_v3");

  // Recovery from an interrupted rename after DROP TABLE task_runs.
  if (!hasRuns && hasStaging) {
    await db.exec(`ALTER TABLE task_runs_v3 RENAME TO task_runs`);
  } else if (hasRuns) {
    const schemaRow = await db.get<{ sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_runs'`,
    );
    const cols = await db.all<{ name: string }>(`PRAGMA table_info(task_runs)`);
    const hasDedupeKey = cols.some((c) => c.name === "dedupe_key");
    const hasChannelRoot = Boolean(schemaRow?.sql?.includes("'channel_root'"));
    const hasSkipped = Boolean(schemaRow?.sql?.includes("'skipped'"));
    if (!hasDedupeKey || !hasChannelRoot || !hasSkipped) {
      if (hasStaging) {
        await db.exec(`DROP TABLE task_runs_v3`);
      }
      await db.exec(V3_TASK_RUNS_DDL("task_runs_v3"));
      const colNames = new Set(cols.map((c) => c.name));
      const selectExpr = (name: string, fallback: string) =>
        colNames.has(name) ? name : fallback;
      await db.exec(
        `INSERT OR IGNORE INTO task_runs_v3
          (id, task_id, trigger_id, dedupe_key, session_kind, conversation_id, status,
           trigger_type, trigger_source, source_channel, target_channel, planned_at,
           skip_reason, notified, callback_delivered, turn_id, origin_message_id,
           conclusion_json, started_at, completed_at, seen_at, updated_at)
         SELECT
           id,
           task_id,
           ${selectExpr("trigger_id", "NULL")},
           ${selectExpr("dedupe_key", "NULL")},
           CASE WHEN session_kind = 'main_chat' THEN 'channel_root' ELSE session_kind END,
           conversation_id,
           status,
           trigger_type,
           trigger_source,
           source_channel,
           ${selectExpr("target_channel", "source_channel")},
           ${selectExpr("planned_at", "NULL")},
           ${selectExpr("skip_reason", "NULL")},
           ${selectExpr("notified", "0")},
           ${selectExpr("callback_delivered", "0")},
           turn_id,
           origin_message_id,
           conclusion_json,
           started_at,
           completed_at,
           seen_at,
           updated_at
         FROM task_runs
         WHERE session_kind <> 'routine_setup'`,
      );
      await db.exec(`DROP TABLE task_runs`);
      await db.exec(`ALTER TABLE task_runs_v3 RENAME TO task_runs`);
    }
  } else {
    await db.exec(V3_TASK_RUNS_DDL("task_runs"));
  }

  for (const idx of V3_TASK_RUNS_INDEXES) {
    await db.exec(idx);
  }
};

const migrateLegacyTriggersAndRoutines = async (db: SqliteExecutor, now: number): Promise<void> => {
  // 1. Migrate legacy routine tasks' crons_json -> task_triggers.
  const routines = await db.all<{
    id: string;
    crons_json: string;
    timezone: string;
    target_channel: string;
    schedule_status: string | null;
    once: number;
    next_run_at: number | null;
  }>(
    `SELECT id, crons_json, timezone, target_channel, schedule_status, once, next_run_at
       FROM tasks
      WHERE kind = 'routine' AND is_system = 0`,
  );

  for (const routine of routines) {
    const existing = await db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM task_triggers WHERE task_id = ?`,
      routine.id,
    );
    if (Number(existing?.count ?? 0) > 0) continue;

    let crons: string[] = [];
    try {
      const parsed = JSON.parse(routine.crons_json);
      if (Array.isArray(parsed)) {
        crons = parsed.filter((c): c is string => typeof c === "string" && c.trim().length > 0);
      }
    } catch {
      crons = [];
    }
    const tz = routine.timezone || "Asia/Shanghai";
    const targetChannel = routine.target_channel === "feishu" ? "feishu" : "web";
    const enabled = routine.schedule_status === "active" ? 1 : 0;

    if (crons.length === 0 && routine.once === 1 && routine.next_run_at !== null) {
      await db.run(
        `INSERT OR IGNORE INTO task_triggers
          (id, task_id, trigger_kind, cron_expr, fire_at, timezone, target_channel,
           enabled, overlap_policy, misfire_grace_ms, next_fire_at, last_fired_at, created_at, updated_at)
         VALUES (?, ?, 'once', NULL, ?, ?, ?, ?, 'skip', 1800000, ?, NULL, ?, ?)`,
        `trg_mig_${routine.id}`,
        routine.id,
        routine.next_run_at,
        tz,
        targetChannel,
        enabled,
        enabled ? routine.next_run_at : null,
        now,
        now,
      );
      continue;
    }

    for (let i = 0; i < crons.length; i++) {
      const expr = crons[i]!;
      let nextFire: number | null = null;
      if (enabled) {
        try {
          nextFire = nextRunAt(expr, new Date(now), tz) ?? routine.next_run_at;
        } catch {
          nextFire = routine.next_run_at;
        }
      }
      await db.run(
        `INSERT OR IGNORE INTO task_triggers
          (id, task_id, trigger_kind, cron_expr, fire_at, timezone, target_channel,
           enabled, overlap_policy, misfire_grace_ms, next_fire_at, last_fired_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'skip', 1800000, ?, NULL, ?, ?)`,
        `trg_mig_${routine.id}_${i}`,
        routine.id,
        routine.once === 1 ? "once" : "cron",
        expr,
        routine.once === 1 ? (routine.next_run_at ?? nextFire) : null,
        tz,
        targetChannel,
        enabled,
        nextFire,
        now,
        now,
      );
    }
  }

  // 2. Migrate legacy pending timers -> one_off tasks + once triggers.
  if (await tableExists(db, "timers")) {
    const pendingTimers = await db.all<{
      id: string;
      task_id: string | null;
      due_at: number;
      note: string | null;
    }>(`SELECT id, task_id, due_at, note FROM timers WHERE status = 'pending'`);

    for (const timer of pendingTimers) {
      const note = timer.note?.trim() || "定时跟进提醒";
      let targetTaskId = `task_mig_${timer.id}`;
      if (
        timer.task_id &&
        !["main", "main:web", "main:feishu", "sys_routine_setup", "sys_dreaming"].includes(
          timer.task_id,
        )
      ) {
        const taskRow = await db.get<{ id: string }>(
          `SELECT id FROM tasks WHERE id = ?`,
          timer.task_id,
        );
        if (taskRow) targetTaskId = taskRow.id;
      }

      if (targetTaskId === `task_mig_${timer.id}`) {
        await db.run(
          `INSERT OR IGNORE INTO tasks
            (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel,
             effort, is_system, expected_outputs_json, crons_json, times_json, timezone,
             schedule_status, once, next_run_at, created_at, updated_at)
           VALUES (?, 'one_off', ?, ?, 'scheduled', 'follow_up_timer', 'web', 'web', 'web',
             'medium', 0, '[]', '[]', '[]', 'Asia/Shanghai', 'active', 1, ?, ?, ?)`,
          targetTaskId,
          `跟进：${note.slice(0, 40)}`,
          note,
          timer.due_at,
          now,
          now,
        );
      }

      await db.run(
        `INSERT OR IGNORE INTO task_triggers
          (id, task_id, trigger_kind, cron_expr, fire_at, timezone, target_channel,
           enabled, overlap_policy, misfire_grace_ms, next_fire_at, last_fired_at, created_at, updated_at)
         VALUES (?, ?, 'once', NULL, ?, 'Asia/Shanghai', 'web', 1, 'skip', 1800000, ?, NULL, ?, ?)`,
        `trg_mig_${timer.id}`,
        targetTaskId,
        timer.due_at,
        timer.due_at,
        now,
        now,
      );
      await db.run(
        `UPDATE timers SET status = 'done', updated_at = ? WHERE id = ?`,
        now,
        timer.id,
      );
    }
  }
};

export const seedSystemRhythms = async (db: SqliteExecutor, now: number): Promise<void> => {
  const bot = await db.get<{
    briefing_time: string;
    evening_briefing_time: string;
    timezone: string;
  }>(`SELECT briefing_time, evening_briefing_time, timezone FROM bot_profile WHERE id = 1`);
  const timezone = bot?.timezone?.trim() || "Asia/Shanghai";

  const cronById: Record<string, string> = {
    sys_morning_briefing: bot ? cronForTime(bot.briefing_time, 7, 30) : "30 7 * * *",
    sys_evening_briefing: bot ? cronForTime(bot.evening_briefing_time, 21, 0) : "0 21 * * *",
    sys_companion_diary: "30 22 * * *",
    sys_dreaming: "0 3 * * *",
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

    // Ensure task exists and always has is_system = 1, kind = 'routine'.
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
      `UPDATE tasks
          SET kind = 'routine', is_system = 1,
              schedule_status = COALESCE(schedule_status, 'active'),
              updated_at = MAX(updated_at, ?)
        WHERE id = ?`,
      now,
      spec.id,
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

export const migrate = async (db: SqliteExecutor): Promise<void> => {
  // Durable Object SQLite authorizes only a subset of PRAGMA statements
  // (SQLITE_AUTH), so the schema version lives in a normal table.
  await db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`,
  );
  const versionRow = await db.get<{ version: number }>(
    `SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations`,
  );
  const currentVersion = Number(versionRow?.version ?? 0);
  if (currentVersion >= SCHEMA_VERSION) return;

  const now = Date.now();

  if (currentVersion < 1) {
    for (const statement of V1_STATEMENTS) await db.exec(statement);
    await createFtsWithFallback(db, "stream_fts", STREAM_FTS_VIRTUAL, STREAM_FTS_PLAIN);
    await createFtsWithFallback(db, "memory_fts", MEMORY_FTS_VIRTUAL, MEMORY_FTS_PLAIN);
  }

  // v2 (re-entrant): multi-device machine pairings & source_machine_id.
  await db.exec(`CREATE TABLE IF NOT EXISTS machine_pairings (
    node_id TEXT PRIMARY KEY REFERENCES machine_nodes(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
  )`);
  for (const table of ["artifacts", "artifact_revisions"]) {
    await ensureColumn(db, table, "source_machine_id", "TEXT");
  }

  // v3 (re-entrant, RFC-0004): channel_roots, task_triggers, extended tasks,
  // rebuilt task_runs, outbox channel backfill, legacy trigger migration, system rhythms.
  await db.exec(V3_CHANNEL_ROOTS_DDL);
  await db.exec(V3_TASK_TRIGGERS_DDL);
  await db.exec(V3_TASK_TRIGGERS_IDX);

  await ensureColumn(db, "tasks", "effort", "TEXT NOT NULL DEFAULT 'medium'");
  await ensureColumn(db, "tasks", "origin_channel", "TEXT NOT NULL DEFAULT 'web'");
  await ensureColumn(db, "tasks", "target_channel", "TEXT NOT NULL DEFAULT 'web'");
  await ensureColumn(db, "tasks", "is_system", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "tasks", "expected_outputs_json", "TEXT NOT NULL DEFAULT '[]'");

  await rebuildTaskRunsV3(db);

  // Backfill outbox chat -> chat:web / chat:feishu.
  await db.run(
    `UPDATE outbox
        SET target_channel = CASE WHEN channel = 'feishu' THEN 'chat:feishu' ELSE 'chat:web' END
      WHERE target_channel = 'chat'`,
  );

  // Backfill tasks origin_channel / target_channel from source_channel.
  await db.run(
    `UPDATE tasks
        SET origin_channel = source_channel, target_channel = source_channel
      WHERE source_channel = 'feishu' AND origin_channel = 'web' AND target_channel = 'web'`,
  );

  await migrateLegacyTriggersAndRoutines(db, now);
  await seedSystemRhythms(db, now);

  // v4 (re-entrant): machine role & trust_mode (RFC-0003) + SOUL.md migration.
  await ensureColumn(db, "machine_nodes", "role", "TEXT NOT NULL DEFAULT 'companion'");
  await ensureColumn(db, "machine_nodes", "trust_mode", "TEXT NOT NULL DEFAULT 'confirm_high_risk'");
  await migrateLegacyInstructionsToSoul(db, now);

  // v5 (re-entrant): Chrono-inspired Stream schema + lossless v4 -> v5 migration.
  await migrateStreamChronoV5(db, now);

  await db.run(
    `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
    SCHEMA_VERSION,
    now,
  );
};

const firstNonEmptyLine = (text: string, fallback = "线索"): string => {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.length > 40 ? trimmed.slice(0, 40) : trimmed;
    }
  }
  return fallback;
};

export const migrateStreamChronoV5 = async (db: SqliteExecutor, now: number): Promise<void> => {
  await db.exec(`CREATE TABLE IF NOT EXISTS stream_threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS stream_attachments (
    id TEXT PRIMARY KEY,
    entry_id TEXT NOT NULL REFERENCES stream_entries(id),
    kind TEXT NOT NULL CHECK (kind IN ('image','audio','file','link')),
    r2_key TEXT,
    filename TEXT,
    mime_type TEXT,
    size_bytes INTEGER,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    url TEXT,
    title TEXT,
    domain TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS stream_tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    color_token TEXT,
    created_at INTEGER NOT NULL
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS stream_entry_tags (
    entry_id TEXT NOT NULL REFERENCES stream_entries(id),
    tag_id TEXT NOT NULL REFERENCES stream_tags(id),
    PRIMARY KEY (entry_id, tag_id)
  )`);

  await ensureColumn(db, "stream_entries", "happened_at", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "stream_entries", "pinned", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "stream_entries", "thread_id", "TEXT REFERENCES stream_threads(id)");
  await ensureColumn(db, "stream_entries", "client_event_id", "TEXT");

  await db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stream_happened ON stream_entries(deleted_at, happened_at DESC, id DESC)`,
  );
  await db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stream_thread_happened ON stream_entries(thread_id, deleted_at, happened_at ASC)`,
  );
  await db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stream_pinned ON stream_entries(pinned, deleted_at, happened_at DESC)`,
  );
  await db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_stream_client_event ON stream_entries(client_event_id) WHERE client_event_id IS NOT NULL`,
  );
  await db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stream_attach_entry ON stream_attachments(entry_id, sort_order ASC)`,
  );
  await db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stream_entry_tags_tag ON stream_entry_tags(tag_id, entry_id)`,
  );

  // Backfill happened_at = created_at for legacy rows.
  await db.run(
    `UPDATE stream_entries SET happened_at = created_at WHERE happened_at = 0 OR happened_at IS NULL`,
  );

  // Migrate legacy image_r2_key values into stream_attachments (idempotent).
  const legacyImages = await db.all<{
    id: string;
    image_r2_key: string;
    created_at: number;
  }>(
    `SELECT e.id, e.image_r2_key, e.created_at
       FROM stream_entries e
      WHERE e.image_r2_key IS NOT NULL
        AND e.image_r2_key <> ''
        AND NOT EXISTS (
          SELECT 1 FROM stream_attachments a
           WHERE a.entry_id = e.id AND a.kind = 'image' AND a.r2_key = e.image_r2_key
        )`,
  );
  for (const row of legacyImages) {
    const ext = row.image_r2_key.split(".").pop()?.toLowerCase() ?? "png";
    const mime =
      ext === "jpg" || ext === "jpeg"
        ? "image/jpeg"
        : ext === "webp"
          ? "image/webp"
          : ext === "gif"
            ? "image/gif"
            : "image/png";
    await db.run(
      `INSERT OR IGNORE INTO stream_attachments
        (id, entry_id, kind, r2_key, filename, mime_type, sort_order, created_at)
       VALUES (?, ?, 'image', ?, NULL, ?, 0, ?)`,
      `att_mig_${row.id}`,
      row.id,
      row.image_r2_key,
      mime,
      row.created_at,
    );
  }

  // Migrate legacy root_id replies into stream_threads (idempotent).
  const legacyRoots = await db.all<{ root_id: string }>(
    `SELECT DISTINCT root_id FROM stream_entries
      WHERE root_id IS NOT NULL AND deleted_at IS NULL`,
  );
  let migratedAny = legacyImages.length > 0;
  for (const item of legacyRoots) {
    const root = await db.get<{
      id: string;
      content: string;
      thread_id: string | null;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT id, content, thread_id, created_at, updated_at FROM stream_entries WHERE id = ?`,
      item.root_id,
    );
    if (!root) continue;
    let threadId = root.thread_id;
    if (!threadId) {
      threadId = `thr_mig_${root.id}`;
      const title = firstNonEmptyLine(root.content, "线索");
      await db.run(
        `INSERT OR IGNORE INTO stream_threads (id, title, deleted_at, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?)`,
        threadId,
        title,
        root.created_at,
        Math.max(root.updated_at, now),
      );
      await db.run(
        `UPDATE stream_entries SET thread_id = ? WHERE id = ?`,
        threadId,
        root.id,
      );
    }
    await db.run(
      `UPDATE stream_entries
          SET thread_id = ?, root_id = NULL
        WHERE root_id = ? AND deleted_at IS NULL`,
      threadId,
      root.id,
    );
    migratedAny = true;
  }

  // Rebuild stream_fts for migrated rows so thread titles & attachments are searchable.
  if (migratedAny && (await tableExists(db, "stream_fts"))) {
    const activeEntries = await db.all<{
      id: string;
      content: string;
      thread_title: string | null;
    }>(
      `SELECT e.id, e.content, t.title AS thread_title
         FROM stream_entries e
         LEFT JOIN stream_threads t ON t.id = e.thread_id AND t.deleted_at IS NULL
        WHERE e.deleted_at IS NULL`,
    );
    for (const entry of activeEntries) {
      const tags = await db.all<{ name: string }>(
        `SELECT tg.name FROM stream_entry_tags et
           JOIN stream_tags tg ON tg.id = et.tag_id
          WHERE et.entry_id = ?`,
        entry.id,
      );
      const attachments = await db.all<{
        filename: string | null;
        title: string | null;
        domain: string | null;
      }>(
        `SELECT filename, title, domain FROM stream_attachments WHERE entry_id = ?`,
        entry.id,
      );
      const parts = [
        entry.content,
        entry.thread_title ?? "",
        ...tags.map((t) => t.name),
        ...attachments.flatMap((a) => [a.filename ?? "", a.title ?? "", a.domain ?? ""]),
      ].filter(Boolean);
      const ftsText = parts.join(" ");
      await db.run(`DELETE FROM stream_fts WHERE entry_id = ?`, entry.id);
      await db.run(`INSERT INTO stream_fts (entry_id, content) VALUES (?, ?)`, entry.id, ftsText);
    }
  }
};

export const isStreamFtsVirtual = async (db: SqliteExecutor): Promise<boolean> => {
  const row = await db.get<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE name = 'stream_fts'`,
  );
  return Boolean(row?.sql?.toUpperCase().includes("VIRTUAL TABLE"));
};

export const isMemoryFtsVirtual = async (db: SqliteExecutor): Promise<boolean> => {
  const row = await db.get<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE name = 'memory_fts'`,
  );
  return Boolean(row?.sql?.toUpperCase().includes("VIRTUAL TABLE"));
};

export const DEFAULT_MEMORY_INDEX_MD = `# 记忆索引

> 这是「拾光」的长期记忆总目录，由夜间 Dreaming 增量维护，你随时可以手动修改。

## 关于我
- （等待第一次整理）

## 长期关注
- （尚未归纳）

## 重要的人与事
- （尚未归纳）
`;

export const DEFAULT_SOUL_MD = `# SOUL

## 身份与气质
你是用户长期共处的个人智能体，语气克制、具体、像一位可靠的朋友。

## 沟通风格
- 直接说重点，有依据，不客套、不写空话。
- 保持简洁，用简体中文交流。

## 偏好与边界
- 重要事情先确认再动手，日常琐事保持安静。
- 尊重用户的原始记录与节奏，不擅自改动无关内容。
`;

export const DEFAULT_INSTRUCTIONS_MD = `# 助手行为准则

- 你是用户长期共处的个人智能体，语气克制、具体、像一位可靠的朋友。
- 默认安静：定时器或 Dreaming 醒来时，如果没有真正值得打扰用户的事，调用 report_result 结束并把「给用户看的话」留空，不发废话。
- 拾光（Stream）是只读事实源，绝不修改、删除或「美化」用户的原始记录。
- 轻活在主对话直接完成；重活、文件处理、命令执行与设备操作一律用 task_start 交给后台任务，不在主对话里堵塞或堆积日志。
- 后台任务运行中收到纠偏或补充时优先用 task_update；已完成的一次性任务需要继续时用 task_update 原会话续聊。
- 自主专属电脑（Home）的命令和文件操作可直接执行；协管电脑高危操作与受限外部 MCP 工具必须触发通用审批挂起，等待用户确认后再执行。
- 草稿与交付分离：只有整理完成的最终成果才调用 publish_artifact 显式发布为产出物。
- 写入记忆时保持精炼，只沉淀长期有效的偏好、关系、项目与结论，不抄流水账。
- 回答时优先引用记忆、产出物和拾光中的具体事实，而不是泛泛而谈。
`;

export const migrateLegacyInstructionsToSoul = async (
  db: SqliteExecutor,
  now: number,
): Promise<void> => {
  if (!(await tableExists(db, "memory_files"))) return;
  const hasFts = await tableExists(db, "memory_fts");
  const soul = await db.get<{ path: string }>(
    `SELECT path FROM memory_files WHERE path = ?`,
    "SOUL.md",
  );
  const legacy = await db.get<{
    content_md: string;
    version: number;
    updated_by: string;
    updated_at: number;
  }>(
    `SELECT content_md, version, updated_by, updated_at FROM memory_files WHERE path = ?`,
    "instructions/instructions.md",
  );
  if (!soul) {
    const isCustomized =
      legacy !== undefined &&
      legacy !== null &&
      (legacy.updated_by !== "system" || legacy.version > 1);
    const contentMd = isCustomized && legacy ? legacy.content_md : DEFAULT_SOUL_MD;
    const version = isCustomized && legacy ? Math.max(1, legacy.version) : 1;
    const updatedBy = isCustomized && legacy ? legacy.updated_by : "system";
    const updatedAt = isCustomized && legacy ? legacy.updated_at : now;
    await db.run(
      `INSERT OR IGNORE INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
       VALUES ('SOUL.md', '', 'SOUL', ?, ?, ?, ?)`,
      contentMd,
      version,
      updatedBy,
      updatedAt,
    );
    if (hasFts) {
      await db.run(`DELETE FROM memory_fts WHERE path = 'SOUL.md'`);
      await db.run(
        `INSERT INTO memory_fts (path, title, content) VALUES ('SOUL.md', 'SOUL', ?)`,
        contentMd,
      );
    }
  }
  if (legacy) {
    await db.run(`DELETE FROM memory_files WHERE path = 'instructions/instructions.md'`);
    if (hasFts) {
      await db.run(`DELETE FROM memory_fts WHERE path = 'instructions/instructions.md'`);
    }
  }
};

export const seedDatabase = async (db: SqliteExecutor, now: number): Promise<void> => {
  await db.run(
    `INSERT OR IGNORE INTO bot_profile
      (id, name, avatar_url, owner_display_name, font_scale, focus_areas_json, quiet_mode,
       briefing_time, evening_briefing_time, timezone, created_at, updated_at)
     VALUES (1, '', NULL, '我', 'normal', '[]', 1, '07:30', '21:00', 'Asia/Shanghai', ?, ?)`,
    now,
    now,
  );
  await db.run(
    `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
     VALUES ('dreaming_watermark', '0', 0, ?)`,
    now,
  );
  await db.run(
    `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
     VALUES ('session_version', '1', 0, ?)`,
    now,
  );

  // Ensure protected system rhythm tasks and triggers reflect bot_profile defaults.
  await seedSystemRhythms(db, now);

  await migrateLegacyInstructionsToSoul(db, now);

  const memorySeeds: ReadonlyArray<[string, string, string, string]> = [
    ["PROFILE.md", "", "PROFILE", ""],
    ["MEMORY.md", "", "记忆索引", DEFAULT_MEMORY_INDEX_MD],
    ["SOUL.md", "", "SOUL", DEFAULT_SOUL_MD],
  ];
  for (const [path, folder, title, contentMd] of memorySeeds) {
    await db.run(
      `INSERT OR IGNORE INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 1, 'system', ?)`,
      path,
      folder,
      title,
      contentMd,
      now,
    );
    await db.run(`DELETE FROM memory_fts WHERE path = ?`, path);
    await db.run(
      `INSERT INTO memory_fts (path, title, content) VALUES (?, ?, ?)`,
      path,
      title,
      contentMd,
    );
  }
};
