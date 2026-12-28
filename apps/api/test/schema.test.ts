import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MEMORY_INDEX_MD,
  DEFAULT_PROFILE_MD,
  DEFAULT_SOUL_MD,
  initializeSchema,
  isMemoryFtsVirtual,
  isMomentFtsVirtual,
  seedDatabase,
} from "../src/durable/schema";
import type { Env } from "../src/env";

const { USER_HUB } = env as unknown as Env;

beforeEach(async () => {
  await reset();
});

describe("UserHub SQLite schema", () => {
  it("creates the moment, RFC-0007, and RFC-0008 tables on first start and keeps references intact on a second start", async () => {
    const stub = USER_HUB.get(USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(`PRAGMA foreign_keys = ON`);

      const columns = await db.all<{ name: string; notnull: number }>(`PRAGMA table_info(moments)`);
      expect(columns.map((c) => c.name).sort()).toEqual([
        "client_event_id",
        "content",
        "created_at",
        "deleted_at",
        "happened_at",
        "id",
        "pinned",
        "thread_id",
        "updated_at",
      ]);
      expect(columns.find((c) => c.name === "happened_at")?.notnull).toBe(1);

      // RFC-0007 bot_profile, avatar_uploads, briefing_notification_claims, and seeds
      const botColumns = (await db.all<{ name: string }>(`PRAGMA table_info(bot_profile)`)).map(
        (c) => c.name,
      );
      expect(botColumns).not.toContain("focus_areas_json");
      expect(botColumns).not.toContain("quiet_mode");
      expect(botColumns).toContain("avatar_kind");
      expect(botColumns).toContain("avatar_id");

      expect(
        await db.get<{ content_md: string }>(
          `SELECT content_md FROM memory_files WHERE path = 'SOUL.md'`,
        ),
      ).toEqual({
        content_md: DEFAULT_SOUL_MD,
      });
      expect(
        await db.get<{ content_md: string }>(
          `SELECT content_md FROM memory_files WHERE path = 'PROFILE.md'`,
        ),
      ).toEqual({
        content_md: DEFAULT_PROFILE_MD,
      });
      expect(
        await db.get<{ content_md: string }>(
          `SELECT content_md FROM memory_files WHERE path = 'MEMORY.md'`,
        ),
      ).toEqual({
        content_md: DEFAULT_MEMORY_INDEX_MD,
      });

      await db.run(
        `INSERT INTO app_config (key, value_json, encrypted, updated_at)
         VALUES ('onboarding', '{"status":"completed","welcome":"suppressed"}', 0, 10)`,
      );
      await db.run(
        `UPDATE memory_files SET content_md = '# custom profile\n', version = 2, updated_by = 'user', updated_at = 10
          WHERE path = 'PROFILE.md'`,
      );
      await db.run(`DELETE FROM memory_fts WHERE path = 'PROFILE.md'`);
      await db.run(
        `INSERT INTO memory_fts (path, title, content) VALUES ('PROFILE.md', 'PROFILE', '# custom profile\n')`,
      );

      await db.run(
        `INSERT INTO avatar_uploads (id, r2_key, mime_type, size_bytes, created_at)
         VALUES ('av_1', 'avatars/av_1.png', 'image/png', 128, 10)`,
      );
      await db.run(
        `INSERT INTO briefing_notification_claims (dedupe_key, notified_at)
         VALUES ('briefing:2026-12-27:morning', 10)`,
      );

      // RFC-0008 tasks, task_runs, artifacts, artifact_revisions, artifact_shares
      const taskColumns = (await db.all<{ name: string }>(`PRAGMA table_info(tasks)`)).map(
        (c) => c.name,
      );
      expect(taskColumns).not.toContain("source_artifact_ids_json");
      expect(taskColumns).toContain("source_artifact_refs_json");
      expect(taskColumns).toContain("execution_scope");
      expect(taskColumns).toContain("authorized_machine_ids_json");

      const runColumns = (await db.all<{ name: string }>(`PRAGMA table_info(task_runs)`)).map(
        (c) => c.name,
      );
      expect(runColumns).toContain("execution_scope");
      expect(runColumns).toContain("execution_context_json");

      const revIndexes = (
        await db.all<{ name: string }>(`PRAGMA index_list(artifact_revisions)`)
      ).map((i) => i.name);
      expect(revIndexes).toContain("idx_artifact_revisions_task");
      expect(revIndexes).toContain("idx_artifact_revisions_run");

      await db.run(
        `INSERT INTO threads (id, title, created_at, updated_at) VALUES ('th', '旅行', 1, 1)`,
      );
      await db.run(`INSERT INTO moments (id, thread_id, client_event_id, happened_at, created_at, updated_at)
                    VALUES ('m', 'th', 'capture', 1, 2, 2)`);
      await db.run(`INSERT INTO tags (id, name, created_at) VALUES ('tag', '风景', 2)`);
      await db.run(`INSERT INTO moment_tags (moment_id, tag_id) VALUES ('m', 'tag')`);
      await db.run(`INSERT INTO moment_attachments (id, moment_id, kind, r2_key, created_at)
                    VALUES ('a', 'm', 'image', 'photo.jpg', 2)`);
      await db.run(`INSERT INTO moment_fts (moment_id, content) VALUES ('m', '旅行 风景')`);
      await db.run(`INSERT INTO tasks
                    (id, kind, title, source_moment_ids_json, source_artifact_refs_json, execution_scope, authorized_machine_ids_json, created_at, updated_at)
                    VALUES ('trip', 'one_off', '整理照片', '["m"]', '[{"artifact_id":"art_web","version":1}]', 'memory_import', '["node_1"]', 3, 3)`);
      await expect(
        db.run(
          `INSERT INTO tasks (id, kind, title, execution_scope, created_at, updated_at)
           VALUES ('bad_scope', 'one_off', 'bad', 'unknown', 3, 3)`,
        ),
      ).rejects.toThrow();

      await db.run(
        `INSERT INTO artifacts (id, title, type, mime_type, current_version, size_bytes, created_at, updated_at)
         VALUES ('art_web', '交互页', 'web', 'text/html', 1, 42, 4, 4)`,
      );
      await db.run(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, language, summary, base_version, content_text, size_bytes, created_at)
         VALUES ('arev_1', 'art_web', 1, '交互页', 'web', 'text/html', 'html', '摘要', NULL, '<html></html>', 42, 4)`,
      );
      await db.run(
        `INSERT INTO artifact_shares (artifact_id, version, token_hash, binding_id, updated_at)
         VALUES ('art_web', 1, 'hash_1', 'bind_1', 5)`,
      );
      await expect(
        db.run(
          `INSERT INTO artifact_shares (artifact_id, version, token_hash, binding_id, updated_at)
           VALUES ('art_web', 99, 'hash_2', 'bind_2', 6)`,
        ),
      ).rejects.toThrow();

      // Idempotent repeat initialization preserves terminal state, seeds, and user revisions
      await initializeSchema(db);
      await seedDatabase(db, Date.now());

      expect(
        await db.all(`SELECT m.happened_at, th.title, t.name, a.r2_key, f.content
                           FROM moments m JOIN threads th ON th.id = m.thread_id
                           JOIN moment_tags mt ON mt.moment_id = m.id JOIN tags t ON t.id = mt.tag_id
                           JOIN moment_attachments a ON a.moment_id = m.id
                           JOIN moment_fts f ON f.moment_id = m.id WHERE m.id = 'm'`),
      ).toEqual([
        { happened_at: 1, title: "旅行", name: "风景", r2_key: "photo.jpg", content: "旅行 风景" },
      ]);
      expect(
        await db.get(
          `SELECT source_moment_ids_json, source_artifact_refs_json, execution_scope, authorized_machine_ids_json FROM tasks WHERE id = 'trip'`,
        ),
      ).toEqual({
        source_moment_ids_json: '["m"]',
        source_artifact_refs_json: '[{"artifact_id":"art_web","version":1}]',
        execution_scope: "memory_import",
        authorized_machine_ids_json: '["node_1"]',
      });
      expect(
        await db.get<{ value_json: string }>(
          `SELECT value_json FROM app_config WHERE key = 'onboarding'`,
        ),
      ).toEqual({ value_json: '{"status":"completed","welcome":"suppressed"}' });
      expect(
        await db.get<{ content_md: string; version: number; updated_by: string }>(
          `SELECT content_md, version, updated_by FROM memory_files WHERE path = 'PROFILE.md'`,
        ),
      ).toEqual({ content_md: "# custom profile\n", version: 2, updated_by: "user" });
      expect(
        await db.get<{ content: string }>(
          `SELECT content FROM memory_fts WHERE path = 'PROFILE.md'`,
        ),
      ).toEqual({ content: "# custom profile\n" });
      expect(
        await db.get<{ content_md: string }>(
          `SELECT content_md FROM memory_files WHERE path = 'SOUL.md'`,
        ),
      ).toEqual({ content_md: DEFAULT_SOUL_MD });
      expect(
        await db.get<{ content_md: string }>(
          `SELECT content_md FROM memory_files WHERE path = 'MEMORY.md'`,
        ),
      ).toEqual({ content_md: DEFAULT_MEMORY_INDEX_MD });
      expect(
        await db.get<{ share_epoch: number }>(
          `SELECT share_epoch FROM artifacts WHERE id = 'art_web'`,
        ),
      ).toEqual({ share_epoch: 0 });
      expect(
        await db.runCounted(`INSERT OR IGNORE INTO briefing_notification_claims (dedupe_key, notified_at)
                             VALUES ('briefing:2026-12-27:morning', 99)`),
      ).toBe(0);
      expect(
        await db.runCounted(`INSERT OR IGNORE INTO moments (id, client_event_id, happened_at, created_at, updated_at)
                                  VALUES ('duplicate', 'capture', 1, 2, 2)`),
      ).toBe(0);
    });
  });

  it("uses ordinary searchable tables when the trigram tokenizer is unavailable", async () => {
    const stub = USER_HUB.get(USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      // The constructor already initialized both indexes in this isolated test object.
      await db.exec(`DROP TABLE moment_fts`);
      await db.exec(`DROP TABLE memory_fts`);
      const exec = db.exec.bind(db);
      const ddl = vi.spyOn(db, "exec").mockImplementation(async (sql) => {
        if (sql.startsWith("CREATE VIRTUAL TABLE")) throw new Error("no such tokenizer: trigram");
        await exec(sql);
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await initializeSchema(db);
      } finally {
        ddl.mockRestore();
        warn.mockRestore();
      }
      await seedDatabase(db, Date.now());
      await db.run(`INSERT INTO moment_fts (moment_id, content) VALUES ('m', '旅行')`);
      await initializeSchema(db);
      await seedDatabase(db, Date.now());
      expect(await isMomentFtsVirtual(db)).toBe(false);
      expect(await isMemoryFtsVirtual(db)).toBe(false);
      expect(await db.all(`SELECT moment_id FROM moment_fts WHERE content LIKE '%旅行%'`)).toEqual([
        { moment_id: "m" },
      ]);
      expect(await db.all(`SELECT content FROM memory_fts WHERE path = 'SOUL.md'`)).toEqual([
        { content: DEFAULT_SOUL_MD },
      ]);
      expect(await db.all(`SELECT content FROM memory_fts WHERE path = 'PROFILE.md'`)).toEqual([
        { content: DEFAULT_PROFILE_MD },
      ]);
      expect(await db.all(`SELECT content FROM memory_fts WHERE path = 'MEMORY.md'`)).toEqual([
        { content: DEFAULT_MEMORY_INDEX_MD },
      ]);
    });
  });
});
