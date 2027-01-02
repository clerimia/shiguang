import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  SqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUSINESS_SCHEMA_TABLE,
  CURRENT_BUSINESS_SCHEMA_VERSION,
  FROZEN_MIGRATION_CHECKSUMS,
  MOMENT_FTS_VIRTUAL,
  RUNTIME_SCHEMA_TABLE,
  SHIGUANG_MIGRATIONS,
  applyBusinessMigrations,
  assertPublishedMigrationsImmutable,
  assessSchemaCompatibility,
  computeMigrationChecksum,
  readBusinessSchemaVersion,
  readRuntimeSchemaVersion,
  verifySchemaHealth,
} from "../src/durable/migrations";
import {
  initializeSchema,
  isMemoryFtsVirtual,
  isMomentFtsVirtual,
  seedDatabase,
} from "../src/durable/schema";
import { UserHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";

const { USER_HUB } = env as unknown as Env;

async function withEmptyDatabase(check: (db: DurableObjectSqliteDatabase) => Promise<void>) {
  const stub = USER_HUB.get(USER_HUB.newUniqueId());
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.deleteAll();
    const db = new DurableObjectSqliteDatabase(state.storage);
    await check(db);
  });
}

beforeEach(async () => {
  await reset();
});

describe("business schema Chord migrations", () => {
  it("establishes frozen v1 baseline tracked independently of pi_* tables and preserves state on re-init", async () => {
    expect(BUSINESS_SCHEMA_TABLE).toBe("shiguang_schema");
    expect(BUSINESS_SCHEMA_TABLE.startsWith("pi_")).toBe(false);
    expect(RUNTIME_SCHEMA_TABLE).toBe("pi_durable_schema");
    expect(SHIGUANG_MIGRATIONS.map((m) => m.version)).toEqual([1, 2, 3]);
    expect(CURRENT_BUSINESS_SCHEMA_VERSION).toBe(3);

    await withEmptyDatabase(async (db) => {
      expect(await readBusinessSchemaVersion(db)).toBe(0);
      expect(await readRuntimeSchemaVersion(db)).toBe(0);

      await initializeSchema(db);
      await seedDatabase(db, 1000);

      expect(await readBusinessSchemaVersion(db)).toBe(3);
      // Business migration must not touch pi_* runtime schema tables.
      expect(await readRuntimeSchemaVersion(db)).toBe(0);
      expect(
        await db.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi_%'`),
      ).toEqual([]);

      // Opening Pi Durable storage tracks its own version in pi_durable_schema independently.
      const piStorage = await SqliteStorage.open(db, { prefix: "pi_" });
      try {
        expect(await readRuntimeSchemaVersion(db)).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
        expect(await readBusinessSchemaVersion(db)).toBe(3);
      } finally {
        await piStorage.close({} as never);
      }

      // Insert sample data across seeds, revisions, and references before re-init.
      await db.run(
        `INSERT INTO threads (id, title, created_at, updated_at) VALUES ('th_1', '日常', 1000, 1000)`,
      );
      await db.run(
        `INSERT INTO moments (id, content, happened_at, thread_id, created_at, updated_at)
         VALUES ('mom_1', '第一条记录', 1000, 'th_1', 1000, 1000)`,
      );
      await db.run(
        `INSERT INTO memory_revisions (id, file_path, prev_md, next_md, prev_version, next_version, created_at)
         VALUES ('mrev_1', 'PROFILE.md', 'old', 'new', 1, 2, 1000)`,
      );
      await db.run(
        `INSERT INTO memory_references (id, file_path, source_run_id, created_at)
         VALUES ('mref_1', 'PROFILE.md', 'run_1', 1000)`,
      );

      await initializeSchema(db);
      await seedDatabase(db, 2000);

      expect(await readBusinessSchemaVersion(db)).toBe(3);
      expect(await readRuntimeSchemaVersion(db)).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
      expect(await db.get(`SELECT COUNT(*) AS count FROM memory_files WHERE is_core = 1`)).toEqual({
        count: 3,
      });
      expect(await db.get(`SELECT COUNT(*) AS count FROM memory_revisions`)).toEqual({ count: 1 });
      expect(await db.get(`SELECT COUNT(*) AS count FROM memory_references`)).toEqual({ count: 1 });
      expect(await db.get(`SELECT thread_id FROM moments WHERE id = 'mom_1'`)).toEqual({
        thread_id: "th_1",
      });
    });
  });

  it("enforces published migration immutability, contiguous ordering, integrity, FK, index, and FTS5 checks", async () => {
    await assertPublishedMigrationsImmutable();
    expect(Object.isFrozen(SHIGUANG_MIGRATIONS)).toBe(true);
    expect(Object.isFrozen(SHIGUANG_MIGRATIONS[0])).toBe(true);
    expect(Object.isFrozen(SHIGUANG_MIGRATIONS[0]!.statements)).toBe(true);
    expect(Object.keys(FROZEN_MIGRATION_CHECKSUMS)).toEqual(["1", "2", "3"]);

    // Tampering with a published migration must be caught by the CI guard.
    const tampered = Object.freeze([
      Object.freeze({
        version: 1,
        statements: Object.freeze([
          ...SHIGUANG_MIGRATIONS[0]!.statements,
          "CREATE TABLE extra (id TEXT PRIMARY KEY)",
        ]),
      }),
      SHIGUANG_MIGRATIONS[1]!,
      SHIGUANG_MIGRATIONS[2]!,
    ]);
    await expect(assertPublishedMigrationsImmutable(tampered)).rejects.toThrow(
      /checksum mismatch/i,
    );
    expect(await computeMigrationChecksum(tampered[0]!)).not.toBe(FROZEN_MIGRATION_CHECKSUMS[1]);

    // Unfrozen or reordered published migrations must also be rejected.
    await expect(
      assertPublishedMigrationsImmutable([{ version: 1, statements: [] }]),
    ).rejects.toThrow(/frozen/i);

    // Non-contiguous or out-of-order migrations must be rejected before running any DDL.
    await withEmptyDatabase(async (db) => {
      await expect(
        applyBusinessMigrations(db, [
          { version: 1, statements: ["CREATE TABLE t1 (id TEXT PRIMARY KEY)"] },
          { version: 3, statements: ["CREATE TABLE t3 (id TEXT PRIMARY KEY)"] },
        ]),
      ).rejects.toThrow(/contiguous/i);
      expect(await readBusinessSchemaVersion(db)).toBe(0);

      await initializeSchema(db);
      await seedDatabase(db, 1000);

      await db.run(
        `INSERT INTO threads (id, title, created_at, updated_at) VALUES ('th', '工作', 1, 1)`,
      );
      await db.run(
        `INSERT INTO moments (id, content, happened_at, thread_id, created_at, updated_at)
         VALUES ('m1', '测试全文检索', 1, 'th', 1, 1)`,
      );
      await db.run(`INSERT INTO moment_fts (moment_id, content) VALUES ('m1', '测试全文检索')`);

      const health = await verifySchemaHealth(db);
      expect(health).toEqual({
        integrityOk: true,
        fkViolations: [],
        businessVersion: CURRENT_BUSINESS_SCHEMA_VERSION,
        runtimeVersion: 0,
      });

      expect(await isMomentFtsVirtual(db)).toBe(true);
      expect(await isMemoryFtsVirtual(db)).toBe(true);
      expect(
        await db.all(`SELECT moment_id FROM moment_fts WHERE moment_fts MATCH '"全文检索"'`),
      ).toEqual([{ moment_id: "m1" }]);

      const indexes = (
        await db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
      ).map((r) => r.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          "idx_moments_client_event",
          "idx_task_runs_dedupe",
          "idx_outbox_run_answer",
          "machine_home",
          "idx_artifact_shares_binding",
        ]),
      );
    });
  });

  it("drills expand, backfill, and switch on a synthetic baseline without touching pi_* tables", async () => {
    await withEmptyDatabase(async (db) => {
      // 1. Start on frozen v1 baseline + Pi runtime + realistic synthetic rows.
      await initializeSchema(db);
      await seedDatabase(db, 1000);
      const piStorage = await SqliteStorage.open(db, { prefix: "pi_" });
      await piStorage.close({} as never);

      await db.run(
        `INSERT INTO threads (id, title, created_at, updated_at) VALUES ('th_1', '阅读', 100, 100)`,
      );
      await db.run(
        `INSERT INTO moments (id, content, happened_at, thread_id, client_event_id, created_at, updated_at)
         VALUES ('m_1', '读完了设计文档', 200, 'th_1', 'evt_1', 200, 200)`,
      );
      await db.run(`INSERT INTO tags (id, name, created_at) VALUES ('tag_1', '笔记', 200)`);
      await db.run(`INSERT INTO moment_tags (moment_id, tag_id) VALUES ('m_1', 'tag_1')`);
      await db.run(
        `INSERT INTO moment_attachments (id, moment_id, kind, url, created_at)
         VALUES ('att_1', 'm_1', 'link', 'https://example.com', 200)`,
      );

      // 2. Synthetic v2 (Expand + Backfill): add nullable columns and backfill from existing rows.
      // 3. Synthetic v3 (Switch): rebuild table with tightened constraint & index, preserving FKs & rows.
      const syntheticMigrations = [
        ...SHIGUANG_MIGRATIONS,
        {
          version: CURRENT_BUSINESS_SCHEMA_VERSION + 1,
          statements: [
            `ALTER TABLE moments ADD COLUMN capture_source TEXT`,
            `UPDATE moments SET capture_source = CASE WHEN client_event_id IS NOT NULL THEN 'offline_queue' ELSE 'manual' END WHERE capture_source IS NULL`,
          ],
        },
        {
          version: CURRENT_BUSINESS_SCHEMA_VERSION + 2,
          statements: [
            `CREATE TABLE _tmp_moment_tags AS SELECT moment_id, tag_id FROM moment_tags`,
            `CREATE TABLE _tmp_moment_attachments AS SELECT * FROM moment_attachments`,
            `DROP TABLE moment_tags`,
            `DROP TABLE moment_attachments`,
            `CREATE TABLE moments_next (
              id TEXT PRIMARY KEY,
              content TEXT NOT NULL DEFAULT '',
              happened_at INTEGER NOT NULL,
              pinned INTEGER NOT NULL DEFAULT 0,
              thread_id TEXT REFERENCES threads(id),
              client_event_id TEXT,
              purge_after INTEGER,
              capture_source TEXT NOT NULL DEFAULT 'manual' CHECK (capture_source IN ('manual','offline_queue','webhook')),
              deleted_at INTEGER,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            )`,
            `INSERT INTO moments_next (id, content, happened_at, pinned, thread_id, client_event_id, purge_after, capture_source, deleted_at, created_at, updated_at)
             SELECT id, content, happened_at, pinned, thread_id, client_event_id, purge_after, COALESCE(capture_source, 'manual'), deleted_at, created_at, updated_at FROM moments`,
            `DROP TABLE moments`,
            `ALTER TABLE moments_next RENAME TO moments`,
            `CREATE INDEX idx_moments_happened ON moments(deleted_at, happened_at DESC, id DESC)`,
            `CREATE INDEX idx_moments_thread_happened ON moments(thread_id, deleted_at, happened_at ASC, id ASC)`,
            `CREATE INDEX idx_moments_created ON moments(deleted_at, created_at, id)`,
            `CREATE INDEX idx_moments_pinned ON moments(pinned, deleted_at, happened_at DESC)`,
            `CREATE UNIQUE INDEX idx_moments_client_event ON moments(client_event_id) WHERE client_event_id IS NOT NULL`,
            `CREATE INDEX idx_moments_purge_after ON moments(deleted_at, purge_after) WHERE deleted_at IS NOT NULL`,
            `CREATE INDEX idx_moments_capture_source ON moments(capture_source, created_at DESC)`,
            `CREATE TABLE moment_tags (
              moment_id TEXT NOT NULL REFERENCES moments(id),
              tag_id TEXT NOT NULL REFERENCES tags(id),
              PRIMARY KEY (moment_id, tag_id)
            )`,
            `CREATE INDEX idx_moment_tags_tag ON moment_tags(tag_id, moment_id)`,
            `INSERT INTO moment_tags SELECT moment_id, tag_id FROM _tmp_moment_tags`,
            `DROP TABLE _tmp_moment_tags`,
            `CREATE TABLE moment_attachments (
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
            `CREATE INDEX idx_moment_attachments_moment ON moment_attachments(moment_id, sort_order ASC)`,
            `INSERT INTO moment_attachments SELECT * FROM _tmp_moment_attachments`,
            `DROP TABLE _tmp_moment_attachments`,
          ],
        },
      ];

      await applyBusinessMigrations(db, syntheticMigrations);

      const health = await verifySchemaHealth(db);
      expect(health).toEqual({
        integrityOk: true,
        fkViolations: [],
        businessVersion: CURRENT_BUSINESS_SCHEMA_VERSION + 2,
        runtimeVersion: CURRENT_SQLITE_SCHEMA_VERSION,
      });
      expect(await db.get(`SELECT capture_source FROM moments WHERE id = 'm_1'`)).toEqual({
        capture_source: "offline_queue",
      });
      await expect(
        db.run(
          `INSERT INTO moments (id, content, happened_at, capture_source, created_at, updated_at)
           VALUES ('bad', 'x', 300, 'invalid_source', 300, 300)`,
        ),
      ).rejects.toThrow();
    });
  });

  it("rolls back completely on mid-migration interruption/error without half-committing", async () => {
    // 1. Mid-v1 failure on empty DB leaves zero tables and version 0.
    await withEmptyDatabase(async (db) => {
      let execCount = 0;
      const faultyDb: typeof db = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
        transaction: <T>(
          cb: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>,
        ) =>
          db.transaction((tx) =>
            cb({
              exec: async (sql: string) => {
                execCount++;
                if (execCount === 8) throw new Error("injected mid-v1 interruption");
                return tx.exec(sql);
              },
              run: tx.run.bind(tx),
              runCounted: tx.runCounted.bind(tx),
              get: tx.get.bind(tx),
              all: tx.all.bind(tx),
            }),
          ),
      });

      await expect(initializeSchema(faultyDb)).rejects.toThrow("injected mid-v1 interruption");
      expect(await readBusinessSchemaVersion(db)).toBe(0);
      expect(
        await db.all(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
        ),
      ).toEqual([]);
    });

    // 2. Mid-upgrade failure (v1 -> v2 -> v3 where v3 fails) preserves v1 data and version 1.
    await withEmptyDatabase(async (db) => {
      await initializeSchema(db);
      await seedDatabase(db, 1000);
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at)
         VALUES ('m_keep', '不可丢失的记录', 1000, 1000, 1000)`,
      );

      await expect(
        applyBusinessMigrations(db, [
          ...SHIGUANG_MIGRATIONS,
          {
            version: CURRENT_BUSINESS_SCHEMA_VERSION + 1,
            statements: [
              `ALTER TABLE moments ADD COLUMN temp_tag TEXT`,
              `UPDATE moments SET temp_tag = 'next' WHERE id = 'm_keep'`,
            ],
          },
          {
            version: CURRENT_BUSINESS_SCHEMA_VERSION + 2,
            statements: [
              `CREATE TABLE v3_half (id TEXT PRIMARY KEY)`,
              `THIS IS INVALID SQL TO TRIGGER ROLLBACK`,
            ],
          },
        ]),
      ).rejects.toThrow();

      expect(await readBusinessSchemaVersion(db)).toBe(CURRENT_BUSINESS_SCHEMA_VERSION);
      expect(await db.get(`SELECT content FROM moments WHERE id = 'm_keep'`)).toEqual({
        content: "不可丢失的记录",
      });
      const momentCols = (await db.all<{ name: string }>(`PRAGMA table_info(moments)`)).map(
        (c) => c.name,
      );
      expect(momentCols).not.toContain("temp_tag");
      expect(
        await db.get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'v3_half'`),
      ).toBeUndefined();
    });
  });

  it("rejects unknown ahead schema versions explicitly without swallowing errors and blocks UserHub writes (fail-closed)", async () => {
    const aheadVersionError = new RegExp(
      `SQLite schema version 99 is newer than supported version ${CURRENT_BUSINESS_SCHEMA_VERSION}`,
    );
    await withEmptyDatabase(async (db) => {
      await initializeSchema(db);
      await seedDatabase(db, 1000);
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at)
         VALUES ('m_ahead', '超前版本数据', 1000, 1000, 1000)`,
      );
      await db.run(`UPDATE ${BUSINESS_SCHEMA_TABLE} SET version = 99 WHERE singleton = 1`);

      await expect(initializeSchema(db)).rejects.toThrow(aheadVersionError);
      expect(await readBusinessSchemaVersion(db)).toBe(99);
      expect(await db.get(`SELECT content FROM moments WHERE id = 'm_ahead'`)).toEqual({
        content: "超前版本数据",
      });
    });

    // Real UserHub DO fail-closed behavior when stored schema version is ahead of code.
    const stub = USER_HUB.get(USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      state.storage.sql.exec(
        `UPDATE ${BUSINESS_SCHEMA_TABLE} SET version = 99 WHERE singleton = 1`,
      );
    });

    // Re-instantiating UserHub against the ahead-version DO fails closed and blocks writes.
    await expect(
      runInDurableObject(stub, async (_instance, state) => {
        const restarted = new UserHub(state, env as unknown as Env);
        const results = await Promise.allSettled([
          restarted.bootstrap(),
          restarted.createMoment({ content: "should be blocked" }),
          restarted.sendChat({ text: "should be blocked" }),
          restarted.fetch(new Request("https://example.com/")),
          restarted.alarm(),
        ]);
        for (const res of results) {
          expect(res.status).toBe("rejected");
          if (res.status === "rejected") {
            expect(String(res.reason)).toMatch(aheadVersionError);
          }
        }
        expect(state.storage.sql.exec(`SELECT COUNT(*) AS count FROM moments`).one().count).toBe(0);
      }),
    ).rejects.toThrow(aheadVersionError);
  });

  it("proves compatible read/write and safe rollback boundaries across DO class, runtime tables, and business schema", async () => {
    // 1. Isolated sample: compatible window (previous compatible release <-> current release on v1).
    await withEmptyDatabase(async (db) => {
      await initializeSchema(db);
      await seedDatabase(db, 1000);
      const pi = await SqliteStorage.open(db, { prefix: "pi_" });
      await pi.close({} as never);

      // Previous compatible version writes sample data.
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at)
         VALUES ('m_prev', '上一版本写入', 1000, 1000, 1000)`,
      );
      await db.run(
        `INSERT INTO artifacts (id, title, type, created_at, updated_at)
         VALUES ('art_prev', '旧版产物', 'document', 1000, 1000)`,
      );
      await db.run(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, content_text, base_version, created_at)
         VALUES ('arev_1', 'art_prev', 1, '旧版产物', 'document', 'text/markdown', '# v1', NULL, 1000)`,
      );

      // Current version reads & appends new records and a v2 revision.
      await initializeSchema(db);
      await seedDatabase(db, 2000);
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at)
         VALUES ('m_curr', '当前版本写入', 2000, 2000, 2000)`,
      );
      await db.run(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, content_text, base_version, created_at)
         VALUES ('arev_2', 'art_prev', 2, '当前版本修订', 'document', 'text/markdown', '# v2', 1, 2000)`,
      );
      await db.run(
        `UPDATE artifacts SET current_version = 2, title = '当前版本修订', updated_at = 2000 WHERE id = 'art_prev'`,
      );

      // Simulated rollback to previous compatible release reads/writes shared v1 schema cleanly.
      await initializeSchema(db);
      const moments = await db.all<{ id: string; content: string }>(
        `SELECT id, content FROM moments ORDER BY happened_at ASC`,
      );
      expect(moments).toEqual([
        { id: "m_prev", content: "上一版本写入" },
        { id: "m_curr", content: "当前版本写入" },
      ]);
      await db.run(`UPDATE moments SET content = '回退后继续可写' WHERE id = 'm_curr'`);
      expect(await db.get(`SELECT content FROM moments WHERE id = 'm_curr'`)).toEqual({
        content: "回退后继续可写",
      });

      const compat = assessSchemaCompatibility({
        doClassChanged: false,
        dbRuntimeVersion: await readRuntimeSchemaVersion(db),
        supportedRuntimeVersion: CURRENT_SQLITE_SCHEMA_VERSION,
        dbBusinessVersion: await readBusinessSchemaVersion(db),
        supportedBusinessVersion: CURRENT_BUSINESS_SCHEMA_VERSION,
        businessSchemaChangeKind: "additive_compatible",
      });
      expect(compat).toEqual({
        outcome: "compatible",
        safeToBoot: true,
        safeToRollback: true,
        layers: {
          doClass: "compatible",
          runtimeTable: "compatible",
          businessSchema: "compatible",
        },
        reasons: [],
      });
    });

    // 2. Isolated sample: additive expand-only table layout remains query-compatible with older writers before version switch.
    await withEmptyDatabase(async (db) => {
      await initializeSchema(db);
      const nextVer = CURRENT_BUSINESS_SCHEMA_VERSION + 1;
      await applyBusinessMigrations(db, [
        ...SHIGUANG_MIGRATIONS,
        {
          version: nextVer,
          statements: [
            `ALTER TABLE moments ADD COLUMN extra_meta TEXT DEFAULT NULL`,
            `CREATE TABLE IF NOT EXISTS moment_reactions (id TEXT PRIMARY KEY, moment_id TEXT NOT NULL REFERENCES moments(id))`,
          ],
        },
      ]);
      // Current-shape insert/select works against the expanded table without referencing extra_meta.
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at)
         VALUES ('m_exp', '扩展表兼容写入', 3000, 3000, 3000)`,
      );
      expect(
        await db.get(`SELECT id, content, extra_meta FROM moments WHERE id = 'm_exp'`),
      ).toEqual({
        id: "m_exp",
        content: "扩展表兼容写入",
        extra_meta: null,
      });
      // Once shiguang_schema advances, booting older code is blocked & requires forward-fix.
      await expect(initializeSchema(db)).rejects.toThrow(
        new RegExp(
          `SQLite schema version ${nextVer} is newer than supported version ${CURRENT_BUSINESS_SCHEMA_VERSION}`,
        ),
      );
      const aheadBusiness = assessSchemaCompatibility({
        doClassChanged: false,
        dbRuntimeVersion: CURRENT_SQLITE_SCHEMA_VERSION,
        supportedRuntimeVersion: CURRENT_SQLITE_SCHEMA_VERSION,
        dbBusinessVersion: await readBusinessSchemaVersion(db),
        supportedBusinessVersion: CURRENT_BUSINESS_SCHEMA_VERSION,
        businessSchemaChangeKind: "breaking_switch",
      });
      expect(aheadBusiness.outcome).toBe("requires_forward_fix_or_maintenance");
      expect(aheadBusiness.safeToBoot).toBe(false);
      expect(aheadBusiness.safeToRollback).toBe(false);
      expect(aheadBusiness.layers.businessSchema).toBe("requires_forward_fix_or_maintenance");
      expect(aheadBusiness.layers.runtimeTable).toBe("compatible");
    });

    // 3. Isolated sample: runtime table (pi_durable_schema) ahead of pi-durable fails closed independently of business schema.
    await withEmptyDatabase(async (db) => {
      await initializeSchema(db);
      const pi = await SqliteStorage.open(db, { prefix: "pi_" });
      await pi.close({} as never);
      await db.run(
        `UPDATE ${RUNTIME_SCHEMA_TABLE} SET version = ? WHERE singleton = 1`,
        CURRENT_SQLITE_SCHEMA_VERSION + 1,
      );

      await expect(SqliteStorage.open(db, { prefix: "pi_" })).rejects.toThrow(
        new RegExp(
          `SQLite schema version ${CURRENT_SQLITE_SCHEMA_VERSION + 1} is newer than supported version ${CURRENT_SQLITE_SCHEMA_VERSION}`,
        ),
      );
      expect(await readBusinessSchemaVersion(db)).toBe(CURRENT_BUSINESS_SCHEMA_VERSION);

      const aheadRuntime = assessSchemaCompatibility({
        doClassChanged: false,
        dbRuntimeVersion: await readRuntimeSchemaVersion(db),
        supportedRuntimeVersion: CURRENT_SQLITE_SCHEMA_VERSION,
        dbBusinessVersion: await readBusinessSchemaVersion(db),
        supportedBusinessVersion: CURRENT_BUSINESS_SCHEMA_VERSION,
      });
      expect(aheadRuntime.outcome).toBe("requires_forward_fix_or_maintenance");
      expect(aheadRuntime.safeToBoot).toBe(false);
      expect(aheadRuntime.safeToRollback).toBe(false);
      expect(aheadRuntime.layers.runtimeTable).toBe("requires_forward_fix_or_maintenance");
      expect(aheadRuntime.layers.businessSchema).toBe("compatible");
    });

    // 4. DO class boundary change requires DO migration / maintenance, distinct from SQLite tables.
    const doClassChange = assessSchemaCompatibility({
      doClassChanged: true,
      dbRuntimeVersion: CURRENT_SQLITE_SCHEMA_VERSION,
      supportedRuntimeVersion: CURRENT_SQLITE_SCHEMA_VERSION,
      dbBusinessVersion: 1,
      supportedBusinessVersion: 1,
    });
    expect(doClassChange.outcome).toBe("requires_do_migration_or_maintenance");
    expect(doClassChange.safeToBoot).toBe(false);
    expect(doClassChange.safeToRollback).toBe(false);
    expect(doClassChange.layers.doClass).toBe("requires_do_migration_or_maintenance");
    expect(doClassChange.layers.runtimeTable).toBe("compatible");
    expect(doClassChange.layers.businessSchema).toBe("compatible");
  });

  it("redacts FTS fallback errors, still falls back to plain tables, and rethrows other failures", async () => {
    const simulatedSecret = "token=fts-simulated-sensitive-value";
    const ftsUnavailableError = new Error(
      `no such module: fts5 (upstream detail: ${simulatedSecret})`,
    );
    const logged: string[] = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(" "));
    };
    const spies = [
      vi.spyOn(console, "log").mockImplementation(capture),
      vi.spyOn(console, "warn").mockImplementation(capture),
      vi.spyOn(console, "error").mockImplementation(capture),
    ];
    try {
      await withEmptyDatabase(async (db) => {
        const ftsBlockedDb: typeof db = Object.assign(
          Object.create(Object.getPrototypeOf(db)),
          db,
          {
            transaction: <T>(
              cb: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>,
            ) =>
              db.transaction((tx) =>
                cb({
                  exec: async (sql: string) => {
                    if (sql.includes("USING fts5")) throw ftsUnavailableError;
                    return tx.exec(sql);
                  },
                  run: tx.run.bind(tx),
                  runCounted: tx.runCounted.bind(tx),
                  get: tx.get.bind(tx),
                  all: tx.all.bind(tx),
                }),
              ),
          },
        );

        await applyBusinessMigrations(ftsBlockedDb, [
          {
            version: 1,
            statements: ["CREATE TABLE plain_probe (id TEXT PRIMARY KEY)", MOMENT_FTS_VIRTUAL],
          },
        ]);

        expect(await readBusinessSchemaVersion(db)).toBe(1);
        expect(await isMomentFtsVirtual(db)).toBe(false);
        expect(
          (await db.all<{ name: string }>(`PRAGMA table_info(moment_fts)`)).map((c) => c.name),
        ).toEqual(["moment_id", "content"]);
      });

      const joined = logged.join("\n");
      expect(joined).toContain("migrations.fts_fallback");
      expect(joined).not.toContain(simulatedSecret);
      expect(joined).not.toContain("fts-simulated-sensitive-value");
      expect(joined).not.toContain("no such module: fts5");

      const loggedCountBeforeFatal = logged.length;
      await withEmptyDatabase(async (db) => {
        const fatalError = new Error("database disk image is malformed");
        const failingDb: typeof db = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
          transaction: <T>(
            cb: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>,
          ) =>
            db.transaction((tx) =>
              cb({
                exec: async (sql: string) => {
                  if (sql === MOMENT_FTS_VIRTUAL) throw fatalError;
                  return tx.exec(sql);
                },
                run: tx.run.bind(tx),
                runCounted: tx.runCounted.bind(tx),
                get: tx.get.bind(tx),
                all: tx.all.bind(tx),
              }),
            ),
        });

        await expect(
          applyBusinessMigrations(failingDb, [{ version: 1, statements: [MOMENT_FTS_VIRTUAL] }]),
        ).rejects.toBe(fatalError);
        expect(await readBusinessSchemaVersion(db)).toBe(0);
        expect(logged.slice(loggedCountBeforeFatal)).toEqual([]);
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
