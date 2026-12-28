import type { SqliteExecutor } from "./sqlite";
import { nextRunAt } from "../lib/cron";
import { DEFAULT_MEMORY_MD, DEFAULT_PROFILE_MD, DEFAULT_SOUL_MD } from "../services/profile";

export { DEFAULT_MEMORY_MD, DEFAULT_PROFILE_MD, DEFAULT_SOUL_MD };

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

const SCHEMA_STATEMENTS: readonly string[] = [
  /* ---------------------------------------------------------------- */
  /* Bot profile & encrypted single-user app config                    */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS bot_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT,
    owner_display_name TEXT NOT NULL DEFAULT '我',
    font_scale TEXT NOT NULL DEFAULT 'normal' CHECK (font_scale IN ('normal','large')),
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
  /* Layer 1: Moment Stream (拾光 — pure recording, zero AI pollution)        */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS moments (
    id TEXT PRIMARY KEY,
    content TEXT NOT NULL DEFAULT '',
    happened_at INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    thread_id TEXT REFERENCES threads(id),
    client_event_id TEXT,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_moments_happened ON moments(deleted_at, happened_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_moments_thread_happened ON moments(thread_id, deleted_at, happened_at ASC, id ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_moments_created ON moments(deleted_at, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_moments_pinned ON moments(pinned, deleted_at, happened_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_moments_client_event ON moments(client_event_id) WHERE client_event_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    color_token TEXT,
    created_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS moment_tags (
    moment_id TEXT NOT NULL REFERENCES moments(id),
    tag_id TEXT NOT NULL REFERENCES tags(id),
    PRIMARY KEY (moment_id, tag_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_moment_tags_tag ON moment_tags(tag_id, moment_id)`,

  `CREATE TABLE IF NOT EXISTS moment_attachments (
    id TEXT PRIMARY KEY,
    moment_id TEXT NOT NULL REFERENCES moments(id),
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_moment_attachments_moment ON moment_attachments(moment_id, sort_order ASC)`,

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
      CHECK (source IN ('user_request','agent_delegation','routine_schedule','follow_up_timer','briefing_schedule','dreaming_schedule','memory_import')),
    source_channel TEXT NOT NULL DEFAULT 'web' CHECK (source_channel IN ('web','feishu')),
    origin_channel TEXT NOT NULL DEFAULT 'web',
    target_channel TEXT NOT NULL DEFAULT 'web',
    effort TEXT NOT NULL DEFAULT 'medium',
    is_system INTEGER NOT NULL DEFAULT 0,
    expected_outputs_json TEXT NOT NULL DEFAULT '[]',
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
    source_moment_ids_json TEXT NOT NULL DEFAULT '[]',
    source_artifact_refs_json TEXT NOT NULL DEFAULT '[]',
    authorized_machine_id TEXT,
    authorized_machine_role TEXT CHECK (authorized_machine_role IN ('primary','server','companion')),
    memory_import_path TEXT,
    memory_import_attachment_refs_json TEXT NOT NULL DEFAULT '[]',
    completed_at INTEGER,
    seen_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_kind_created ON tasks(kind, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_next_run ON tasks(schedule_status, next_run_at) WHERE next_run_at IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS task_triggers (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('once','cron')),
    cron_expr TEXT,
    fire_at INTEGER,
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    target_channel TEXT NOT NULL DEFAULT 'web' CHECK (target_channel IN ('web','feishu')),
    authorized_machine_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    overlap_policy TEXT NOT NULL DEFAULT 'skip'
      CHECK (overlap_policy IN ('skip','cancel_previous','allow')),
    misfire_grace_ms INTEGER NOT NULL DEFAULT 1800000,
    next_fire_at INTEGER,
    last_fired_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_triggers_due ON task_triggers(enabled, next_fire_at) WHERE enabled = 1 AND next_fire_at IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS task_runs (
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
    authorized_machine_id TEXT,
    authorized_machine_role TEXT CHECK (authorized_machine_role IN ('primary','server','companion')),
    memory_import_path TEXT,
    memory_import_attachment_refs_json TEXT NOT NULL DEFAULT '[]',
    prior_artifact_refs_json TEXT NOT NULL DEFAULT '[]',
    artifact_refs_json TEXT NOT NULL DEFAULT '[]',
    published_artifact_refs_json TEXT NOT NULL DEFAULT '[]',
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_conv ON task_runs(conversation_id) WHERE conversation_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status, updated_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_task_runs_dedupe ON task_runs(dedupe_key) WHERE dedupe_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_queued ON task_runs(status, planned_at, started_at) WHERE status = 'queued'`,

  /* ---------------------------------------------------------------- */
  /* Artifacts & immutable ArtifactRevisions (explicit atomic publish) */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('document','code','data','file','web')),
    mime_type TEXT NOT NULL DEFAULT 'text/markdown',
    language TEXT,
    current_version INTEGER NOT NULL DEFAULT 1
      CHECK (typeof(current_version) = 'integer' AND current_version BETWEEN 1 AND 9007199254740991),
    size_bytes INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    run_id TEXT,
    source_machine_id TEXT,
    source_machine_path TEXT,
    share_epoch INTEGER NOT NULL DEFAULT 0
      CHECK (typeof(share_epoch) = 'integer' AND share_epoch BETWEEN 0 AND 9007199254740991),
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_type_created ON artifacts(deleted_at, type, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id, created_at DESC) WHERE task_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS artifact_revisions (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version BETWEEN 1 AND 9007199254740991),
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    type TEXT NOT NULL CHECK (type IN ('document','code','data','file','web')),
    language TEXT,
    summary TEXT NOT NULL DEFAULT '',
    base_version INTEGER CHECK (
      (version = 1 AND base_version IS NULL) OR
      (typeof(base_version) = 'integer' AND base_version >= 1 AND base_version < version)
    ),
    mime_type TEXT NOT NULL,
    content_text TEXT,
    r2_key TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    change_note TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    run_id TEXT,
    source_machine_id TEXT,
    source_machine_path TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, version),
    FOREIGN KEY (artifact_id, base_version) REFERENCES artifact_revisions(artifact_id, version)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_revisions_artifact ON artifact_revisions(artifact_id, version DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_revisions_task ON artifact_revisions(task_id, created_at DESC) WHERE task_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_revisions_run ON artifact_revisions(run_id, created_at) WHERE run_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS artifact_shares (
    artifact_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    binding_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (artifact_id, version) REFERENCES artifact_revisions(artifact_id, version) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_shares_binding ON artifact_shares(binding_id)`,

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
    is_core INTEGER NOT NULL DEFAULT 0 CHECK (is_core IN (0,1)),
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
    prev_version INTEGER,
    next_version INTEGER,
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
  `CREATE TRIGGER IF NOT EXISTS prevent_core_memory_delete
     BEFORE DELETE ON memory_files
     WHEN OLD.is_core = 1
     BEGIN SELECT RAISE(ABORT, 'core memory file cannot be deleted'); END`,
  `CREATE TRIGGER IF NOT EXISTS prevent_core_memory_rename
     BEFORE UPDATE OF path ON memory_files
     WHEN OLD.is_core = 1 AND NEW.path <> OLD.path
     BEGIN SELECT RAISE(ABORT, 'core memory file cannot be renamed'); END`,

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
    authorized_machine_id TEXT,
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
  /* Channels (root sessions, Feishu DM dedup & delivery)              */
  /* ---------------------------------------------------------------- */
  `CREATE TABLE IF NOT EXISTS channel_roots (
    channel TEXT PRIMARY KEY CHECK (channel IN ('web','feishu')),
    conversation_id INTEGER NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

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
    role TEXT NOT NULL DEFAULT 'companion',
    trust_mode TEXT NOT NULL DEFAULT 'confirm_high_risk',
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

  `CREATE UNIQUE INDEX IF NOT EXISTS machine_home ON machine_nodes(role) WHERE role='primary'`,

  `CREATE TABLE IF NOT EXISTS machine_installations (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('primary','server')),
    code_hash TEXT UNIQUE,
    expires_at INTEGER NOT NULL,
    stage TEXT NOT NULL DEFAULT 'waiting',
    node_id TEXT,
    error TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS machine_pairings (
    node_id TEXT PRIMARY KEY REFERENCES machine_nodes(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL
  )`,
];

/* FTS5 virtual tables with safe plain-table fallback when trigram is unavailable */
const MOMENT_FTS_VIRTUAL = `CREATE VIRTUAL TABLE IF NOT EXISTS moment_fts USING fts5(
  moment_id UNINDEXED,
  content,
  tokenize = 'trigram'
)`;

const MOMENT_FTS_PLAIN = `CREATE TABLE IF NOT EXISTS moment_fts (
  moment_id TEXT PRIMARY KEY,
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

export const initializeSchema = async (db: SqliteExecutor): Promise<void> => {
  for (const statement of SCHEMA_STATEMENTS) await db.exec(statement);
  await createFtsWithFallback(db, "moment_fts", MOMENT_FTS_VIRTUAL, MOMENT_FTS_PLAIN);
  await createFtsWithFallback(db, "memory_fts", MEMORY_FTS_VIRTUAL, MEMORY_FTS_PLAIN);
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

export const seedDatabase = async (db: SqliteExecutor, now: number): Promise<void> => {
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
