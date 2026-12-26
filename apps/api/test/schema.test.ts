import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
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
  it("creates the moment tables on first start and keeps references intact on a second start", async () => {
    const stub = USER_HUB.get(USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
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
      await db.run(`INSERT INTO tasks (id, kind, title, source_moment_ids_json, created_at, updated_at)
                    VALUES ('trip', 'one_off', '整理照片', '["m"]', 3, 3)`);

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
      expect(await db.get(`SELECT source_moment_ids_json FROM tasks WHERE id = 'trip'`)).toEqual({
        source_moment_ids_json: '["m"]',
      });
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
    });
  });
});
