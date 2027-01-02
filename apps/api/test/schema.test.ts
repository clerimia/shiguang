import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  artifactRefSchema,
  chatSendSchema,
  notificationForBriefing,
  onboardingCompleteSchema,
  publishArtifactInputSchema,
  taskSourceSchema,
  wsFrameSchema,
} from "@shiguang/shared";
import {
  initializeSchema,
  isMemoryFtsVirtual,
  isMomentFtsVirtual,
  seedDatabase,
} from "../src/durable/schema";
import type { Env } from "../src/env";
import { DEFAULT_SOUL_MD } from "@shiguang/shared/profile";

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
        "purge_after",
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
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAll();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const wrapTx = (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => ({
        exec: async (sql: string) => {
          if (sql.startsWith("CREATE VIRTUAL TABLE")) throw new Error("no such tokenizer: trigram");
          return tx.exec(sql);
        },
        run: tx.run.bind(tx),
        runCounted: tx.runCounted.bind(tx),
        get: tx.get.bind(tx),
        all: tx.all.bind(tx),
      });
      const proxyDb: typeof db = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
        transaction: <T>(
          cb: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>,
        ) => db.transaction((tx) => cb(wrapTx(tx))),
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await initializeSchema(proxyDb);
      } finally {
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

  it("keeps RFC state, import recovery, device authorization, and version baselines across reinitialization", async () => {
    const stub = USER_HUB.get(USER_HUB.newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      await initializeSchema(db);
      await seedDatabase(db, 1000);

      await db.run(
        `INSERT INTO tasks
          (id, kind, title, source, memory_import_path, memory_import_attachment_refs_json,
           source_artifact_refs_json, authorized_machine_id, created_at, updated_at)
         VALUES ('import-task', 'one_off', '整理导入', 'memory_import', ?, ?, ?, ?, ?, ?)`,
        "notes/raw.md",
        '["media/import-image"]',
        '[{"artifact_id":"art_1","version":2}]',
        "mach_server",
        1000,
        1000,
      );
      await db.run(
        `INSERT INTO task_runs
          (id, task_id, memory_import_path, memory_import_attachment_refs_json,
           prior_artifact_refs_json, authorized_machine_id, started_at, updated_at)
         VALUES ('import-run', 'import-task', ?, ?, ?, ?, ?, ?)`,
        "notes/raw.md",
        '["media/import-image"]',
        '[{"artifact_id":"art_1","version":2}]',
        "mach_server",
        1000,
        1000,
      );
      await db.run(
        `INSERT INTO task_triggers
          (id, task_id, trigger_kind, authorized_machine_id, created_at, updated_at)
         VALUES ('import-trigger', 'import-task', 'once', ?, ?, ?)`,
        "mach_server",
        1000,
        1000,
      );
      await db.run(
        `INSERT INTO artifacts (id, title, type, mime_type, created_at, updated_at)
         VALUES ('art_1', '网页快照', 'web', 'text/html', ?, ?)`,
        1000,
        1000,
      );
      await db.run(
        `INSERT INTO artifact_revisions
          (id, artifact_id, version, title, type, base_version, mime_type, content_text, created_at)
         VALUES ('art_1_v1', 'art_1', 1, '网页快照', 'web', NULL, 'text/html', '<p>v1</p>', ?)`,
        1000,
      );
      await db.run(
        `INSERT INTO artifact_shares (artifact_id, version, token_hash, binding_id, updated_at)
         VALUES ('art_1', 1, 'hash-1', 'binding-1', ?)`,
        1000,
      );
      await db.run(
        `INSERT INTO daily_briefings
          (date, period, title, summary, sections_json, highlights_json, pending_reminders_json, created_at, updated_at)
         VALUES ('2026-12-27', 'morning', '早间简报', '一次', '[]', '[]', '[]', ?, ?)`,
        1000,
        1000,
      );
      expect(await db.get(`SELECT COUNT(*) AS count FROM memory_files`)).toEqual({ count: 3 });
      expect(await db.get(`SELECT content_md FROM memory_files WHERE path = 'PROFILE.md'`)).toEqual(
        {
          content_md: expect.stringContaining("## 明确兴趣"),
        },
      );
      await db.run(
        `UPDATE memory_files SET content_md = '主人已确认的画像' WHERE path = 'PROFILE.md'`,
      );

      await initializeSchema(db);
      await seedDatabase(db, 2000);

      expect(
        await db.get(`SELECT value_json FROM app_config WHERE key = 'onboarding_status'`),
      ).toEqual({
        value_json: '"pending"',
      });
      expect(
        await db.get(`SELECT content_md, is_core FROM memory_files WHERE path = 'PROFILE.md'`),
      ).toEqual({
        content_md: "主人已确认的画像",
        is_core: 1,
      });
      expect(
        await db.get(
          `SELECT source, memory_import_path, memory_import_attachment_refs_json, source_artifact_refs_json,
                  authorized_machine_id FROM tasks WHERE id = 'import-task'`,
        ),
      ).toEqual({
        source: "memory_import",
        memory_import_path: "notes/raw.md",
        memory_import_attachment_refs_json: '["media/import-image"]',
        source_artifact_refs_json: '[{"artifact_id":"art_1","version":2}]',
        authorized_machine_id: "mach_server",
      });
      expect(
        await db.get(
          `SELECT memory_import_path, memory_import_attachment_refs_json, prior_artifact_refs_json,
                  authorized_machine_id FROM task_runs WHERE id = 'import-run'`,
        ),
      ).toEqual({
        memory_import_path: "notes/raw.md",
        memory_import_attachment_refs_json: '["media/import-image"]',
        prior_artifact_refs_json: '[{"artifact_id":"art_1","version":2}]',
        authorized_machine_id: "mach_server",
      });
      expect(
        await db.get(`SELECT authorized_machine_id FROM task_triggers WHERE id = 'import-trigger'`),
      ).toEqual({ authorized_machine_id: "mach_server" });
      expect(await db.get(`SELECT type, share_epoch FROM artifacts WHERE id = 'art_1'`)).toEqual({
        type: "web",
        share_epoch: 0,
      });
      expect(
        await db.get(
          `SELECT title, type, base_version FROM artifact_revisions WHERE id = 'art_1_v1'`,
        ),
      ).toEqual({
        title: "网页快照",
        type: "web",
        base_version: null,
      });
      expect(
        await db.get(
          `SELECT COUNT(*) AS count FROM daily_briefings WHERE date = '2026-12-27' AND period = 'morning'`,
        ),
      ).toEqual({ count: 1 });
      expect(
        await db.runCounted(
          `INSERT OR IGNORE INTO daily_briefings
          (date, period, title, summary, sections_json, highlights_json, pending_reminders_json, created_at, updated_at)
         VALUES ('2026-12-27', 'morning', '重复', '', '[]', '[]', '[]', 3000, 3000)`,
        ),
      ).toBe(0);
    });
  });

  it("accepts the RFC contract shapes and keeps briefing notification dedupe separate from outbox", () => {
    expect(taskSourceSchema.safeParse("memory_import").success).toBe(true);
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "小明",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "preset-1" },
        profile: { mode: "initialize", expected_version: 1, content_md: "# 我对你的了解" },
      }).success,
    ).toBe(true);
    expect(onboardingCompleteSchema.safeParse({ action: "skip" }).success).toBe(true);
    expect(artifactRefSchema.safeParse({ artifact_id: "art_1", version: 2 }).success).toBe(true);
    expect(
      publishArtifactInputSchema.safeParse({
        artifact_id: "art_1",
        base_version: 1,
        expected_current_version: 2,
        title: "v3",
        type: "web",
        content_text: "<p>v3</p>",
      }).success,
    ).toBe(true);
    expect(
      publishArtifactInputSchema.safeParse({
        artifact_id: "art_1",
        base_version: 1,
        title: "缺当前头",
        type: "document",
        content_text: "正文",
      }).success,
    ).toBe(false);
    expect(
      chatSendSchema.safeParse({ artifact_refs: [{ artifact_id: "art_1", version: 2 }] }).success,
    ).toBe(true);
    expect(
      wsFrameSchema.safeParse({
        type: "briefing.updated",
        date: "2026-12-27",
        period: "morning",
        notify: true,
      }).success,
    ).toBe(true);
    const prefs = {
      enabled: true,
      categories: { approval: true, briefing: true, proactive: true },
    };
    expect(
      notificationForBriefing({ date: "2026-12-27", period: "morning", notify: true }, prefs),
    ).toEqual({
      title: "拾光",
      body: "今日简报已送达",
      tag: "shiguang-briefing-2026-12-27-morning",
      url: "/briefing?date=2026-12-27&period=morning",
    });
    expect(
      notificationForBriefing({ date: "2026-12-27", period: "morning", notify: false }, prefs),
    ).toBeNull();
  });
});
