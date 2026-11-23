import { seedMemoryFiles } from "./repos/memory";

const BASE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS companion (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT,
    focus_areas_json TEXT NOT NULL DEFAULT '[]',
    quiet_mode INTEGER NOT NULL DEFAULT 1,
    briefing_time TEXT NOT NULL DEFAULT '07:30',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS corridor_atoms (
    id TEXT PRIMARY KEY,
    root_id TEXT REFERENCES corridor_atoms(id),
    content TEXT NOT NULL DEFAULT '',
    image_r2_key TEXT,
    handed_off_at INTEGER,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_corridor_root ON corridor_atoms(root_id, deleted_at, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_corridor_created ON corridor_atoms(root_id, deleted_at, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS routines (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cron_expr TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('main_chat','task','routine_run','dreaming')),
    routine_id TEXT,
    workflow_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running'
      CHECK (status IN ('running','waiting_approval','done','failed','cancelled')),
    source_thread_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS session_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','step','system')),
    step_name TEXT,
    content_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session ON session_messages(session_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS event_inbox (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    target_session_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','processing','done','dropped','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_pending ON event_inbox(status, target_session_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    target_channel TEXT NOT NULL,
    render_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    dispatch_status TEXT NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN ('pending','sent')),
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_channel ON outbox(target_channel, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS memory_files (
    path TEXT PRIMARY KEY,
    folder TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    content_md TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL DEFAULT 'agent',
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS memory_revisions (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    prev_md TEXT,
    next_md TEXT,
    source_run_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_revisions_run ON memory_revisions(source_run_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS run_traces (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    trigger_source TEXT NOT NULL,
    batched_event_count INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    outcome TEXT NOT NULL CHECK (outcome IN ('sent','silent','deferred','failed')),
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_traces_created ON run_traces(created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    workflow_id TEXT,
    tool_name TEXT NOT NULL,
    tool_call_id TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','approved','rejected','expired')),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS timers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('follow_up','schedule')),
    session_id TEXT,
    routine_id TEXT,
    due_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled')),
    note TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_timers_due ON timers(status, due_at)`,
];

const FTS_VIRTUAL = `CREATE VIRTUAL TABLE IF NOT EXISTS corridor_fts USING fts5(
  atom_id UNINDEXED,
  content,
  tokenize = 'trigram'
)`;

const FTS_PLAIN = `CREATE TABLE IF NOT EXISTS corridor_fts (
  atom_id TEXT PRIMARY KEY,
  content TEXT NOT NULL
)`;

type Migration = (sql: SqlStorage) => void;

const MIGRATIONS: Migration[] = [
  (sql) => {
    for (const statement of BASE_STATEMENTS) sql.exec(statement);
    try {
      sql.exec(FTS_VIRTUAL);
    } catch (error) {
      console.warn("[shiguang] FTS5 unavailable, falling back to LIKE search", error);
      sql.exec(FTS_PLAIN);
    }
  },
];

export const migrate = (sql: SqlStorage): void => {
  // Durable Object SQLite authorizes only a subset of PRAGMA statements
  // (SQLITE_AUTH), so the schema version lives in a normal table.
  sql.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`,
  );
  const versionRow = sql
    .exec<{ version: number } & Record<string, SqlStorageValue>>(
      "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
    )
    .toArray()[0];
  const current = Number(versionRow?.version ?? 0);
  for (let index = current; index < MIGRATIONS.length; index += 1) {
    MIGRATIONS[index]!(sql);
    sql.exec(
      `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
      index + 1,
      Date.now(),
    );
  }
};

export const isFtsVirtual = (sql: SqlStorage): boolean => {
  const row = sql
    .exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE name = 'corridor_fts'")
    .toArray()[0];
  return Boolean(row?.sql?.toUpperCase().includes("VIRTUAL TABLE"));
};

export const seedDatabase = (sql: SqlStorage, now: number): void => {
  sql.exec(
    `INSERT OR IGNORE INTO companion
      (id, name, avatar_url, focus_areas_json, quiet_mode, briefing_time, created_at, updated_at)
     VALUES (1, '', NULL, '[]', 1, '07:30', ?, ?)`,
    now,
    now,
  );
  sql.exec(
    `INSERT OR IGNORE INTO sessions
      (id, kind, routine_id, workflow_id, title, status, source_thread_ids_json, created_at, updated_at)
     VALUES ('main', 'main_chat', NULL, NULL, '主对话', 'running', '[]', ?, ?)`,
    now,
    now,
  );
  sql.exec(
    `INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('dreaming_watermark', '0', ?)`,
    now,
  );
  seedMemoryFiles(sql, now);
};
