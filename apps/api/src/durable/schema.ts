import { seedMemoryFiles } from "./repos/memory";
import type { SqliteExecutor } from "./sqlite";

const INITIAL_STATEMENTS = [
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

const SESSIONS_V2 = `CREATE TABLE sessions_v2 (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('main_chat','task','routine_setup','dreaming')),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','waiting_approval','done','failed','cancelled')),
  source TEXT NOT NULL DEFAULT 'user_request'
    CHECK (source IN ('user_request','agent_delegation','routine_schedule','follow_up_timer')),
  routine_id TEXT,
  workflow_id TEXT,
  turn_id TEXT,
  origin_message_id TEXT,
  trigger_type TEXT NOT NULL DEFAULT 'system',
  trigger_source TEXT NOT NULL DEFAULT 'legacy',
  conclusion_json TEXT,
  completed_at INTEGER,
  seen_at INTEGER,
  source_thread_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

// References sessions_v2 so the parent can be dropped while this table holds
// rows; renaming sessions_v2 to sessions rewrites the reference.
const SESSION_MESSAGES_V2 = `CREATE TABLE session_messages_v2 (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions_v2(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','step','system')),
  step_name TEXT,
  content_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`;

const OUTBOX_V2 = `CREATE TABLE outbox_v2 (
  id TEXT PRIMARY KEY,
  target_channel TEXT NOT NULL,
  parts_json TEXT NOT NULL DEFAULT '[]',
  turn_id TEXT NOT NULL,
  trigger_type TEXT NOT NULL DEFAULT 'system',
  trigger_source TEXT NOT NULL DEFAULT 'legacy',
  origin_message_id TEXT,
  is_final INTEGER NOT NULL DEFAULT 1,
  notified INTEGER NOT NULL DEFAULT 0,
  dispatch_status TEXT NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN ('pending','sent')),
  created_at INTEGER NOT NULL
)`;

const ROUTINES_V2 = `CREATE TABLE routines_v2 (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  crons_json TEXT NOT NULL DEFAULT '[]',
  times_json TEXT NOT NULL DEFAULT '[]',
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','ended')),
  once INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

type Migration = (db: SqliteExecutor) => Promise<void>;

const FTS_VIRTUAL = `CREATE VIRTUAL TABLE IF NOT EXISTS corridor_fts USING fts5(
  atom_id UNINDEXED,
  content,
  tokenize = 'trigram'
)`;

const FTS_PLAIN = `CREATE TABLE IF NOT EXISTS corridor_fts (
  atom_id TEXT PRIMARY KEY,
  content TEXT NOT NULL
)`;

interface LegacyOutboxRow {
  id: string;
  target_channel: string;
  render_type: string;
  payload_json: string;
  dispatch_status: string;
  created_at: number;
}

const legacyPayload = (json: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const legacyParts = (row: LegacyOutboxRow): unknown[] => {
  const payload = legacyPayload(row.payload_json);
  switch (row.render_type) {
    case "text_bubble":
      return [
        {
          type: "text",
          text: String(payload.markdown ?? ""),
          ...(Array.isArray(payload.source_thread_ids)
            ? { source_thread_ids: payload.source_thread_ids }
            : {}),
        },
      ];
    case "task_portal_card":
      return [
        {
          type: "task_status",
          task_id: String(payload.task_id ?? ""),
          title: String(payload.title ?? ""),
          status: String(payload.status ?? "running"),
          summary: String(payload.summary ?? ""),
        },
      ];
    case "defer_approval_form":
      return [
        {
          type: "approval_request",
          approval_id: String(payload.approval_id ?? ""),
          workflow_id: payload.workflow_id ?? null,
          tool_name: String(payload.tool_name ?? ""),
          status: String(payload.status ?? "pending"),
          expires_at: String(payload.expires_at ?? ""),
          editable_fields: Array.isArray(payload.editable_fields) ? payload.editable_fields : [],
        },
      ];
    case "briefing_card":
      return [
        {
          type: "briefing",
          date: String(payload.date ?? ""),
          highlights: Array.isArray(payload.highlights) ? payload.highlights : [],
          pending_reminders: Array.isArray(payload.pending_reminders)
            ? payload.pending_reminders
            : [],
        },
      ];
    default:
      return [{ type: "text", text: "" }];
  }
};

const hasColumn = async (db: SqliteExecutor, table: string, column: string): Promise<boolean> => {
  const row = await db.get<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    table,
  );
  if (!row?.sql) return false;
  const pattern = new RegExp(`(^|[^A-Za-z0-9_])${column}([^A-Za-z0-9_]|$)`);
  return pattern.test(row.sql);
};

const addColumnIfMissing = async (
  db: SqliteExecutor,
  table: string,
  column: string,
  ddl: string,
): Promise<void> => {
  if (!(await hasColumn(db, table, column))) {
    await db.exec(ddl);
  }
};

/**
 * Seeded assistant instructions that named tools the agent no longer has.
 * Each pair is (old line, current line); a file is only touched when it still
 * contains the old line verbatim, so hand-edited instructions stay untouched.
 */
export const staleInstructionRewrites: Array<[string, string]> = [
  [
    "- 默认安静：定时器或 Dreaming 醒来时，如果没有真正值得打扰用户的事，调用 stay_silent 结束，不发废话。",
    "- 默认安静：定时器或 Dreaming 醒来时，如果没有真正值得打扰用户的事，调用 report_result 结束并把「给用户看的话」留空，不发废话。",
  ],
  [
    "- 对外发邮件等真实副作用必须通过 defer 审批，绝不擅自执行。",
    "- 对外发邮件等真实副作用必须走 send_email，它会先生成审批卡交给用户批准，绝不擅自执行。",
  ],
];

const MIGRATIONS: Migration[] = [
  async (db) => {
    for (const statement of INITIAL_STATEMENTS) await db.exec(statement);
    try {
      await db.exec(FTS_VIRTUAL);
    } catch (error) {
      console.warn("[shiguang] FTS5 unavailable, falling back to LIKE search", error);
      await db.exec(FTS_PLAIN);
    }
  },
  async (db) => {
    await db.exec(SESSIONS_V2);
    await db.exec(
      `INSERT INTO sessions_v2
        (id, kind, title, status, source, routine_id, workflow_id, trigger_type,
         trigger_source, source_thread_ids_json, created_at, updated_at)
       SELECT id,
              CASE WHEN kind = 'routine_run' THEN 'task' ELSE kind END,
              title,
              status,
              CASE WHEN kind = 'routine_run' THEN 'routine_schedule' ELSE 'user_request' END,
              routine_id,
              workflow_id,
              'system',
              'legacy',
              source_thread_ids_json,
              created_at,
              updated_at
         FROM sessions`,
    );
    const hasSessionMessages = await db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_messages'`,
    );
    if (hasSessionMessages) {
      // session_messages references sessions. Durable Object SQLite enforces
      // foreign keys, and DROP TABLE deletes the parent's rows first, so the
      // child table is rebuilt alongside the parent.
      await db.exec(SESSION_MESSAGES_V2);
      await db.exec(
        `INSERT INTO session_messages_v2
          (id, session_id, role, step_name, content_json, created_at)
         SELECT id, session_id, role, step_name, content_json, created_at
           FROM session_messages`,
      );
      await db.exec(`DROP TABLE session_messages`);
    }
    await db.exec(`DROP TABLE sessions`);
    await db.exec(`ALTER TABLE sessions_v2 RENAME TO sessions`);
    if (hasSessionMessages) {
      await db.exec(`ALTER TABLE session_messages_v2 RENAME TO session_messages`);
      await db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_session ON session_messages(session_id, created_at)`,
      );
    }
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind, created_at DESC)`,
    );

    await db.exec(OUTBOX_V2);
    const legacyRows = await db.all<LegacyOutboxRow>(`SELECT * FROM outbox`);
    for (const row of legacyRows) {
      await db.run(
        `INSERT INTO outbox_v2
          (id, target_channel, parts_json, turn_id, trigger_type, trigger_source,
           origin_message_id, is_final, notified, dispatch_status, created_at)
         VALUES (?, ?, ?, ?, 'system', 'legacy', NULL, 1, ?, ?, ?)`,
        row.id,
        row.target_channel,
        JSON.stringify(legacyParts(row)),
        row.id,
        row.target_channel === "chat" ? 1 : 0,
        row.dispatch_status,
        row.created_at,
      );
    }
    await db.exec(`DROP TABLE outbox`);
    await db.exec(`ALTER TABLE outbox_v2 RENAME TO outbox`);
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_outbox_channel ON outbox(target_channel, created_at DESC)`,
    );
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_outbox_notified ON outbox(notified, created_at DESC)`,
    );

    await db.exec(ROUTINES_V2);
    await db.exec(
      `INSERT INTO routines_v2
        (id, title, prompt, crons_json, times_json, timezone, status, next_run_at, created_at, updated_at)
       SELECT id, title, prompt, json_array(cron_expr), '[]', 'Asia/Shanghai',
              CASE WHEN enabled = 1 THEN 'active' ELSE 'paused' END,
              next_run_at, created_at, updated_at
         FROM routines`,
    );
    await db.exec(`DROP TABLE routines`);
    await db.exec(`ALTER TABLE routines_v2 RENAME TO routines`);

    await addColumnIfMissing(
      db,
      "run_traces",
      "production_kind",
      `ALTER TABLE run_traces ADD COLUMN production_kind TEXT`,
    );

    await db.exec(
      `CREATE TABLE IF NOT EXISTS memory_references (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        source_run_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_memory_refs_path ON memory_references(file_path, created_at DESC)`,
    );
  },
  async (db) => {
    for (const [stale, current] of staleInstructionRewrites) {
      await db.run(
        `UPDATE memory_files
            SET content_md = replace(content_md, ?, ?),
                version = version + 1,
                updated_at = ?
          WHERE path = 'instructions/instructions.md'
            AND instr(content_md, ?) > 0`,
        stale,
        current,
        Date.now(),
        stale,
      );
    }
  },
  async (db) => {
    await db.exec(
      `CREATE TABLE IF NOT EXISTS daily_briefings (
        date TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        sections_json TEXT NOT NULL DEFAULT '[]',
        highlights_json TEXT NOT NULL DEFAULT '[]',
        pending_reminders_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    await db.exec(
      `CREATE TABLE IF NOT EXISTS companion_diaries (
        date TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content_md TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
  },
  async (db) => {
    await addColumnIfMissing(
      db,
      "sessions",
      "conversation_id",
      `ALTER TABLE sessions ADD COLUMN conversation_id INTEGER`,
    );
    await db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_conv ON sessions(conversation_id)`);

    await addColumnIfMissing(
      db,
      "approvals",
      "tool_task_id",
      `ALTER TABLE approvals ADD COLUMN tool_task_id INTEGER`,
    );
    await addColumnIfMissing(
      db,
      "approvals",
      "edited_params_json",
      `ALTER TABLE approvals ADD COLUMN edited_params_json TEXT`,
    );
    await addColumnIfMissing(
      db,
      "approvals",
      "execution_result_json",
      `ALTER TABLE approvals ADD COLUMN execution_result_json TEXT`,
    );
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_approvals_expires ON approvals(status, expires_at)`,
    );

    await addColumnIfMissing(
      db,
      "outbox",
      "run_answer_id",
      `ALTER TABLE outbox ADD COLUMN run_answer_id TEXT`,
    );
    await db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_run_answer ON outbox(run_answer_id) WHERE run_answer_id IS NOT NULL`,
    );

    await addColumnIfMissing(
      db,
      "run_traces",
      "steps_count",
      `ALTER TABLE run_traces ADD COLUMN steps_count INTEGER NOT NULL DEFAULT 0`,
    );

    await db.exec(`DROP TABLE IF EXISTS session_messages`);
    await db.exec(`DROP TABLE IF EXISTS event_inbox`);
  },
  async (db) => {
    await addColumnIfMissing(
      db,
      "run_traces",
      "requests_json",
      "ALTER TABLE run_traces ADD COLUMN requests_json TEXT",
    );
  },
  async (db) => {
    // The logical run id stays stable when a prior day's trace slice is renamed.
    await db.exec(`CREATE TABLE IF NOT EXISTS run_generation_requests (
      run_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      tokens_used INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, request_id)
    )`);
    // v6 retained attempt ids only on open traces. Their aggregate was already
    // charged, so preserve the ids without inventing per-attempt token counts.
    await db.exec(`INSERT OR IGNORE INTO run_generation_requests (run_id, request_id, created_at)
      SELECT t.id, r.value, t.created_at FROM run_traces t, json_each(t.requests_json) r
      WHERE t.requests_json IS NOT NULL AND r.type = 'text'`);
    await db.exec(`UPDATE run_traces SET requests_json = NULL WHERE requests_json IS NOT NULL`);
  },
  async (db) => {
    await db.exec(`CREATE TABLE IF NOT EXISTS memory_folders (
      name TEXT PRIMARY KEY, created_at INTEGER NOT NULL
    )`);
  },
];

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
    "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
  );
  const current = Number(versionRow?.version ?? 0);
  for (let index = current; index < MIGRATIONS.length; index += 1) {
    await MIGRATIONS[index]!(db);
    await db.run(
      `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
      index + 1,
      Date.now(),
    );
  }
};

export const isFtsVirtual = async (db: SqliteExecutor): Promise<boolean> => {
  const row = await db.get<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE name = 'corridor_fts'",
  );
  return Boolean(row?.sql?.toUpperCase().includes("VIRTUAL TABLE"));
};

export const seedDatabase = async (db: SqliteExecutor, now: number): Promise<void> => {
  await db.run(
    `INSERT OR IGNORE INTO companion
      (id, name, avatar_url, focus_areas_json, quiet_mode, briefing_time, created_at, updated_at)
     VALUES (1, '', NULL, '[]', 1, '07:30', ?, ?)`,
    now,
    now,
  );
  await db.run(
    `INSERT OR IGNORE INTO sessions
      (id, kind, title, status, source, routine_id, workflow_id, trigger_type,
       trigger_source, source_thread_ids_json, created_at, updated_at)
     VALUES ('main', 'main_chat', '主对话', 'running', 'user_request', NULL, NULL,
             'system', 'seed', '[]', ?, ?)`,
    now,
    now,
  );
  await db.run(
    `INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('dreaming_watermark', '0', ?)`,
    now,
  );
  await seedMemoryFiles(db, now);
};
