import {
  applySqliteMigrations,
  validateSqliteSchemaPrefix,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteMigration,
} from "@earendil-works/chord/sqlite";

export const BUSINESS_SCHEMA_TABLE = "shiguang_schema";
export const RUNTIME_SCHEMA_TABLE = "pi_durable_schema";

/* FTS5 virtual tables with safe plain-table fallback when trigram is unavailable */
export const MOMENT_FTS_VIRTUAL = `CREATE VIRTUAL TABLE IF NOT EXISTS moment_fts USING fts5(
  moment_id UNINDEXED,
  content,
  tokenize = 'trigram'
)`;

export const MOMENT_FTS_PLAIN = `CREATE TABLE IF NOT EXISTS moment_fts (
  moment_id TEXT PRIMARY KEY,
  content TEXT NOT NULL
)`;

export const MEMORY_FTS_VIRTUAL = `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  path UNINDEXED,
  title,
  content,
  tokenize = 'trigram'
)`;

export const MEMORY_FTS_PLAIN = `CREATE TABLE IF NOT EXISTS memory_fts (
  path TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL
)`;

const FTS_FALLBACK_BY_VIRTUAL = new Map<string, string>([
  [MOMENT_FTS_VIRTUAL, MOMENT_FTS_PLAIN],
  [MEMORY_FTS_VIRTUAL, MEMORY_FTS_PLAIN],
]);

const isFtsUnavailableError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /no such (?:module:\s*fts5|tokenizer:\s*trigram)|fts5/i.test(message);
};

const freezeMigrations = (migrations: SqliteMigration[]): readonly SqliteMigration[] =>
  Object.freeze(
    migrations.map((migration) =>
      Object.freeze({
        version: migration.version,
        statements: Object.freeze([...migration.statements]),
      }),
    ),
  );

/**
 * Frozen v1 production schema baseline (no fabricated pre-launch history).
 * Published entries are immutable; future schema changes MUST append version N + 1.
 */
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
  /* Layer 1: Moment Stream (拾光 — pure recording, zero AI pollution) */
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

  MOMENT_FTS_VIRTUAL,
  MEMORY_FTS_VIRTUAL,
];

/**
 * v2: Moment deletion retention deadline (30 days), pending upload authorization,
 * retryable media GC queue, and durable deletion/restore audit trail (#28).
 */
const V2_STATEMENTS: readonly string[] = [
  `ALTER TABLE moments ADD COLUMN purge_after INTEGER`,
  `UPDATE moments SET purge_after = deleted_at + 2592000000 WHERE deleted_at IS NOT NULL AND purge_after IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_moments_purge_after ON moments(deleted_at, purge_after) WHERE deleted_at IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS moment_pending_uploads (
    r2_key TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_moment_pending_uploads_expires ON moment_pending_uploads(expires_at)`,

  `CREATE TABLE IF NOT EXISTS moment_media_gc (
    r2_key TEXT PRIMARY KEY,
    source_moment_id TEXT,
    eligible_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','deleted','kept_referenced','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_moment_media_gc_due ON moment_media_gc(status, eligible_at, next_retry_at) WHERE status IN ('pending','failed')`,

  `CREATE TABLE IF NOT EXISTS moment_deletion_audit (
    id TEXT PRIMARY KEY,
    moment_id TEXT,
    client_event_id TEXT,
    r2_key TEXT,
    action TEXT NOT NULL CHECK (action IN ('deleted','restored','purged','media_deleted','media_kept_referenced','media_delete_failed')),
    reason TEXT NOT NULL DEFAULT '',
    occurred_at INTEGER NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_moment_deletion_audit_moment ON moment_deletion_audit(moment_id, occurred_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_moment_deletion_audit_client_event ON moment_deletion_audit(client_event_id, occurred_at DESC) WHERE client_event_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_moment_deletion_audit_key ON moment_deletion_audit(r2_key, occurred_at DESC) WHERE r2_key IS NOT NULL`,
];

/**
 * v3: Artifact 30-day retention deadline, retryable media GC queue,
 * and durable share revocation / artifact deletion audit trail (#30).
 */
const V3_STATEMENTS: readonly string[] = [
  `ALTER TABLE artifacts ADD COLUMN purge_after INTEGER`,
  `UPDATE artifacts SET purge_after = deleted_at + 2592000000 WHERE deleted_at IS NOT NULL AND purge_after IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_purge_after ON artifacts(deleted_at, purge_after) WHERE deleted_at IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS artifact_media_gc (
    r2_key TEXT PRIMARY KEY,
    source_artifact_id TEXT,
    eligible_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','deleted','kept_referenced','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_media_gc_due ON artifact_media_gc(status, eligible_at, next_retry_at) WHERE status IN ('pending','failed')`,

  `CREATE TABLE IF NOT EXISTS artifact_audit (
    id TEXT PRIMARY KEY,
    artifact_id TEXT,
    version INTEGER,
    binding_id TEXT,
    share_epoch INTEGER,
    r2_key TEXT,
    action TEXT NOT NULL CHECK (action IN (
      'share_created','share_updated','share_revoked',
      'artifact_deleted','artifact_restored','artifact_purged',
      'media_deleted','media_kept_referenced','media_delete_failed'
    )),
    reason TEXT NOT NULL DEFAULT '',
    occurred_at INTEGER NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_audit_artifact ON artifact_audit(artifact_id, occurred_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_audit_key ON artifact_audit(r2_key, occurred_at DESC) WHERE r2_key IS NOT NULL`,
];

export const SHIGUANG_MIGRATIONS: readonly SqliteMigration[] = freezeMigrations([
  { version: 1, statements: V1_STATEMENTS },
  { version: 2, statements: V2_STATEMENTS },
  { version: 3, statements: V3_STATEMENTS },
]);

export const CURRENT_BUSINESS_SCHEMA_VERSION = SHIGUANG_MIGRATIONS.at(-1)?.version ?? 0;

export async function computeMigrationChecksum(migration: SqliteMigration): Promise<string> {
  const payload = JSON.stringify({
    version: migration.version,
    statements: migration.statements,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Locked SHA-256 checksums for published production migrations.
 * Never modify an existing checksum; append a new migration version instead.
 */
export const FROZEN_MIGRATION_CHECKSUMS: Readonly<Record<number, string>> = Object.freeze({
  1: "84b1453a9db927e2ff269a09a70f4850df61394f6fe6f0b82c1e0a5c710df64f",
  2: "fc90f89bda04301411dcb79147ddfae81f38ed5e270c5c7bd1c1677f6d4430fc",
  3: "cc3bdd5c3344569b59eb76ce3fd8f39177e647deaec5c515f5c6a1a62ce25673",
});

export async function assertPublishedMigrationsImmutable(
  migrations: readonly SqliteMigration[] = SHIGUANG_MIGRATIONS,
  expectedChecksums: Readonly<Record<number, string>> = FROZEN_MIGRATION_CHECKSUMS,
): Promise<void> {
  if (migrations.length === 0) {
    throw new Error("Published migrations must not be empty");
  }
  if (!Object.isFrozen(migrations)) {
    throw new Error("Published migrations list must be frozen");
  }
  for (let index = 0; index < migrations.length; index++) {
    const migration = migrations[index];
    if (!migration || migration.version !== index + 1) {
      throw new Error("Published migrations must have contiguous versions starting at 1");
    }
    if (!Object.isFrozen(migration) || !Object.isFrozen(migration.statements)) {
      throw new Error(`Published migration v${migration.version} must be immutable (frozen)`);
    }
  }
  for (const [versionKey, expected] of Object.entries(expectedChecksums)) {
    const version = Number(versionKey);
    const migration = migrations.find((item) => item.version === version);
    if (!migration) {
      throw new Error(`Published migration v${version} is missing`);
    }
    const actual = await computeMigrationChecksum(migration);
    if (actual !== expected) {
      throw new Error(
        `Published migration v${version} checksum mismatch (immutable guard violated): expected ${expected}, got ${actual}`,
      );
    }
  }
}

export async function verifySchemaHealth(db: SqliteExecutor): Promise<{
  integrityOk: boolean;
  fkViolations: Array<Record<string, unknown>>;
  businessVersion: number;
  runtimeVersion: number;
}> {
  let integrityOk: boolean;
  try {
    const integrityRows = await db.all<{ integrity_check: string }>(`PRAGMA integrity_check`);
    integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === "ok";
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!/SQLITE_AUTH|not authorized/i.test(msg)) throw error;
    // Cloudflare DO SQLite authorizer restricts PRAGMA integrity_check; verify all tables are readable & valid.
    const tables = await db.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    );
    for (const { name } of tables) {
      await db.all(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`);
    }
    integrityOk = tables.length > 0;
  }

  let fkViolations: Array<Record<string, unknown>>;
  try {
    fkViolations = await db.all<Record<string, unknown>>(`PRAGMA foreign_key_check`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!/SQLITE_AUTH|not authorized/i.test(msg)) throw error;
    fkViolations = await checkForeignKeysFallback(db);
  }

  const [businessVersion, runtimeVersion] = await Promise.all([
    readBusinessSchemaVersion(db),
    readRuntimeSchemaVersion(db),
  ]);
  return { integrityOk, fkViolations, businessVersion, runtimeVersion };
}

async function checkForeignKeysFallback(
  db: SqliteExecutor,
): Promise<Array<Record<string, unknown>>> {
  const violations: Array<Record<string, unknown>> = [];
  const tables = await db.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  for (const { name } of tables) {
    const escaped = name.replaceAll('"', '""');
    const fks = await db.all<{
      id: number;
      seq: number;
      table: string;
      from: string;
      to: string;
    }>(`PRAGMA foreign_key_list("${escaped}")`);
    const groups = new Map<number, typeof fks>();
    for (const fk of fks) {
      const list = groups.get(fk.id) ?? [];
      list.push(fk);
      groups.set(fk.id, list);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.seq - b.seq);
      const targetTable = group[0]!.table.replaceAll('"', '""');
      const notNull = group
        .map((c) => `c."${c.from.replaceAll('"', '""')}" IS NOT NULL`)
        .join(" AND ");
      const joinCond = group
        .map((c) => `p."${c.to.replaceAll('"', '""')}" = c."${c.from.replaceAll('"', '""')}"`)
        .join(" AND ");
      const rows = await db.all<Record<string, unknown>>(
        `SELECT c.rowid AS rowid FROM "${escaped}" c WHERE ${notNull} AND NOT EXISTS (SELECT 1 FROM "${targetTable}" p WHERE ${joinCond})`,
      );
      for (const row of rows) {
        violations.push({ table: name, rowid: row.rowid, parent: group[0]!.table });
      }
    }
  }
  return violations;
}

const wrapExecutorWithFtsFallback = (executor: SqliteExecutor): SqliteExecutor => ({
  exec: async (sql: string) => {
    const plainFallback = FTS_FALLBACK_BY_VIRTUAL.get(sql);
    if (!plainFallback) return executor.exec(sql);
    try {
      return await executor.exec(sql);
    } catch (error) {
      if (!isFtsUnavailableError(error)) throw error;
      console.warn("[shiguang] FTS5 unavailable, falling back to plain table", error);
      return executor.exec(plainFallback);
    }
  },
  run: (sql, ...params) => executor.run(sql, ...params),
  runCounted: (sql, ...params) => executor.runCounted(sql, ...params),
  get: (sql, ...params) => executor.get(sql, ...params),
  all: (sql, ...params) => executor.all(sql, ...params),
});

const wrapDatabaseWithFtsFallback = (db: SqliteDatabase): SqliteDatabase => ({
  ...wrapExecutorWithFtsFallback(db),
  transaction: (callback) => db.transaction((tx) => callback(wrapExecutorWithFtsFallback(tx))),
  close: () => db.close(),
});

export async function applyBusinessMigrations(
  database: SqliteDatabase,
  migrations: readonly SqliteMigration[] = SHIGUANG_MIGRATIONS,
  options: { readonly table?: string; readonly ftsFallback?: boolean } = {},
): Promise<void> {
  const table = options.table ?? BUSINESS_SCHEMA_TABLE;
  const ftsFallback = options.ftsFallback ?? true;
  const targetDb = ftsFallback ? wrapDatabaseWithFtsFallback(database) : database;
  await applySqliteMigrations(targetDb, migrations, { table });
}

export async function readSchemaVersion(db: SqliteExecutor, table: string): Promise<number> {
  validateSqliteSchemaPrefix(table);
  const exists = await db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    table,
  );
  if (!exists) return 0;
  const row = await db.get<{ version: number }>(`SELECT version FROM ${table} WHERE singleton = 1`);
  if (
    !row ||
    typeof row.version !== "number" ||
    !Number.isInteger(row.version) ||
    row.version < 0
  ) {
    throw new Error(`SQLite schema metadata is missing or invalid in ${table}`);
  }
  return row.version;
}

export const readBusinessSchemaVersion = (db: SqliteExecutor): Promise<number> =>
  readSchemaVersion(db, BUSINESS_SCHEMA_TABLE);

export const readRuntimeSchemaVersion = (db: SqliteExecutor): Promise<number> =>
  readSchemaVersion(db, RUNTIME_SCHEMA_TABLE);

export type CompatibilityOutcome =
  | "compatible"
  | "upgradeable"
  | "requires_forward_fix_or_maintenance"
  | "requires_do_migration_or_maintenance";

export interface SchemaCompatibilityCheckInput {
  readonly doClassChanged?: boolean;
  readonly dbRuntimeVersion: number;
  readonly supportedRuntimeVersion: number;
  readonly dbBusinessVersion: number;
  readonly supportedBusinessVersion: number;
  readonly businessSchemaChangeKind?: "none" | "additive_compatible" | "breaking_switch";
}

export interface SchemaCompatibilityReport {
  readonly outcome: CompatibilityOutcome;
  readonly safeToBoot: boolean;
  readonly safeToRollback: boolean;
  readonly layers: {
    readonly doClass: CompatibilityOutcome;
    readonly runtimeTable: CompatibilityOutcome;
    readonly businessSchema: CompatibilityOutcome;
  };
  readonly reasons: readonly string[];
}

const OUTCOME_SEVERITY: Record<CompatibilityOutcome, number> = {
  compatible: 0,
  upgradeable: 1,
  requires_forward_fix_or_maintenance: 2,
  requires_do_migration_or_maintenance: 3,
};

export function assessSchemaCompatibility(
  input: SchemaCompatibilityCheckInput,
): SchemaCompatibilityReport {
  const reasons: string[] = [];

  const doClass: CompatibilityOutcome = input.doClassChanged
    ? "requires_do_migration_or_maintenance"
    : "compatible";
  if (doClass === "requires_do_migration_or_maintenance") {
    reasons.push(
      "Durable Object class binding changed; requires DO migration / maintenance rather than code rollback.",
    );
  }

  let runtimeTable: CompatibilityOutcome = "compatible";
  if (input.dbRuntimeVersion > input.supportedRuntimeVersion) {
    runtimeTable = "requires_forward_fix_or_maintenance";
    reasons.push(
      `Pi Durable runtime schema v${input.dbRuntimeVersion} exceeds supported v${input.supportedRuntimeVersion}; forward-fix or maintenance required.`,
    );
  } else if (input.dbRuntimeVersion < input.supportedRuntimeVersion) {
    runtimeTable = "upgradeable";
  }

  let businessSchema: CompatibilityOutcome = "compatible";
  if (input.dbBusinessVersion > input.supportedBusinessVersion) {
    businessSchema = "requires_forward_fix_or_maintenance";
    reasons.push(
      `Business schema v${input.dbBusinessVersion} exceeds supported v${input.supportedBusinessVersion}; forward-fix or maintenance required.`,
    );
  } else if (input.dbBusinessVersion < input.supportedBusinessVersion) {
    businessSchema = "upgradeable";
  } else if (input.businessSchemaChangeKind === "breaking_switch") {
    businessSchema = "requires_forward_fix_or_maintenance";
    reasons.push(
      "Breaking schema switch crosses rollback boundary; forward-fix or maintenance required.",
    );
  }

  const allOutcomes: CompatibilityOutcome[] = [doClass, runtimeTable, businessSchema];
  const outcome = allOutcomes.reduce((worst, next) =>
    OUTCOME_SEVERITY[next] > OUTCOME_SEVERITY[worst] ? next : worst,
  );
  const safeToBoot =
    doClass !== "requires_do_migration_or_maintenance" &&
    runtimeTable !== "requires_forward_fix_or_maintenance" &&
    businessSchema !== "requires_forward_fix_or_maintenance";
  const safeToRollback =
    doClass === "compatible" && runtimeTable === "compatible" && businessSchema === "compatible";

  return {
    outcome,
    safeToBoot,
    safeToRollback,
    layers: { doClass, runtimeTable, businessSchema },
    reasons,
  };
}
