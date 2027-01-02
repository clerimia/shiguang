import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { initializeSchema, seedDatabase } from "../src/durable/schema";
import type { Env } from "../src/env";
import { DEFAULT_MEMORY_MD, DEFAULT_PROFILE_MD, DEFAULT_SOUL_MD } from "@shiguang/shared/profile";

const { USER_HUB } = env as unknown as Env;

async function withEmptyDatabase(check: (db: DurableObjectSqliteDatabase) => Promise<void>) {
  const stub = USER_HUB.get(USER_HUB.newUniqueId());
  await runInDurableObject(stub, async (_instance, state) => {
    // Only this disposable test object has been initialized by the UserHub constructor.
    await state.storage.deleteAll();
    const db = new DurableObjectSqliteDatabase(state.storage);
    expect(
      await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_profile'"),
    ).toEqual([]);
    await initializeSchema(db);
    await seedDatabase(db, 1000);
    await check(db);
  });
}

describe("current UserHub schema", () => {
  it("creates only the current profile and reference columns and keeps authorization and recovery", async () => {
    await withEmptyDatabase(async (db) => {
      const columns = async (table: string) =>
        (await db.all<{ name: string }>(`PRAGMA table_info(${table})`)).map((row) => row.name);
      expect(await columns("bot_profile")).toEqual([
        "id",
        "name",
        "avatar_url",
        "owner_display_name",
        "font_scale",
        "briefing_time",
        "evening_briefing_time",
        "timezone",
        "created_at",
        "updated_at",
      ]);
      for (const table of ["tasks", "task_runs", "task_triggers", "approvals"]) {
        expect(await columns(table)).toContain("authorized_machine_id");
      }
      for (const table of ["tasks", "task_runs"]) {
        expect(await columns(table)).toEqual(
          expect.arrayContaining(["memory_import_path", "memory_import_attachment_refs_json"]),
        );
      }
      expect((await columns("tasks")).filter((name) => name.includes("artifact"))).toEqual([
        "source_artifact_refs_json",
      ]);
      expect((await columns("task_runs")).filter((name) => name.includes("artifact"))).toEqual([
        "prior_artifact_refs_json",
        "artifact_refs_json",
        "published_artifact_refs_json",
      ]);
      expect(await columns("artifact_revisions")).toEqual(
        expect.arrayContaining([
          "artifact_id",
          "version",
          "title",
          "type",
          "language",
          "summary",
          "base_version",
          "task_id",
          "run_id",
          "source_machine_id",
          "source_machine_path",
        ]),
      );
      expect(await columns("artifact_shares")).toEqual([
        "artifact_id",
        "version",
        "token_hash",
        "binding_id",
        "updated_at",
      ]);
      expect(
        await db.all(`SELECT name FROM sqlite_master WHERE type = 'table'
        AND (sql LIKE '%artifact_ids%' OR sql LIKE '%quiet_mode%' OR sql LIKE '%focus_areas%')`),
      ).toEqual([]);
    });
  });

  it.each(["completed", "skipped"])(
    "preserves %s, owner changes, revisions and the search index",
    async (status) => {
      await withEmptyDatabase(async (db) => {
        const seeds = [
          { path: "MEMORY.md", content_md: DEFAULT_MEMORY_MD },
          { path: "PROFILE.md", content_md: DEFAULT_PROFILE_MD },
          { path: "SOUL.md", content_md: DEFAULT_SOUL_MD },
        ];
        expect(
          await db.all(
            "SELECT path, content_md, version, updated_by, is_core FROM memory_files ORDER BY path",
          ),
        ).toEqual(seeds.map((seed) => ({ ...seed, version: 1, updated_by: "system", is_core: 1 })));
        const readIndex = () =>
          db.all("SELECT path, content AS content_md FROM memory_fts ORDER BY path");
        expect(await readIndex()).toEqual(seeds);
        const readState = () =>
          db.all(`SELECT key, value_json FROM app_config
        WHERE key IN ('onboarding_status', 'welcome_decision') ORDER BY key`);
        expect(await readState()).toEqual([{ key: "onboarding_status", value_json: '"pending"' }]);
        const decision = status === "completed" ? "claimed" : "suppressed";
        await db.run(
          "UPDATE app_config SET value_json = ? WHERE key = 'onboarding_status'",
          JSON.stringify(status),
        );
        await db.run(
          "INSERT INTO app_config (key, value_json, updated_at) VALUES ('welcome_decision', ?, 1100)",
          JSON.stringify(decision),
        );
        const edited = DEFAULT_PROFILE_MD.replace("## 明确兴趣", "## 明确兴趣\n- 摄影");
        await db.run(
          `UPDATE memory_files SET content_md = ?, version = 2, updated_by = 'user',
        updated_at = 1200 WHERE path = 'PROFILE.md'`,
          edited,
        );
        await db.run(
          `INSERT INTO memory_revisions
        (id, file_path, prev_md, next_md, prev_version, next_version, created_at)
        VALUES ('edit', 'PROFILE.md', ?, ?, 1, 2, 1200)`,
          DEFAULT_PROFILE_MD,
          edited,
        );
        // A missing index entry must be restored from the saved content.
        await db.run("DELETE FROM memory_fts WHERE path = 'PROFILE.md'");

        await initializeSchema(db);
        await seedDatabase(db, 2000);
        expect(await readState()).toEqual([
          { key: "onboarding_status", value_json: JSON.stringify(status) },
          { key: "welcome_decision", value_json: JSON.stringify(decision) },
        ]);
        expect(
          await db.get(
            "SELECT content_md, version, updated_by, updated_at FROM memory_files WHERE path = 'PROFILE.md'",
          ),
        ).toEqual({
          content_md: edited,
          version: 2,
          updated_by: "user",
          updated_at: 1200,
        });
        expect(
          await db.all("SELECT prev_version, next_version, prev_md, next_md FROM memory_revisions"),
        ).toEqual([
          { prev_version: 1, next_version: 2, prev_md: DEFAULT_PROFILE_MD, next_md: edited },
        ]);
        expect(await readIndex()).toEqual(
          seeds.map((seed) =>
            seed.path === "PROFILE.md" ? { ...seed, content_md: edited } : seed,
          ),
        );
        expect(await db.get("SELECT COUNT(*) AS total FROM tasks WHERE is_system = 1")).toEqual({
          total: 4,
        });
        expect(await db.get("SELECT COUNT(*) AS total FROM task_triggers")).toEqual({ total: 4 });
      });
    },
  );

  it("pins a share to one revision while later versions can branch from v1", async () => {
    await withEmptyDatabase(async (db) => {
      await db.run(`INSERT INTO artifacts (id, title, type, created_at, updated_at)
        VALUES ('a', 'first', 'web', 1, 1), ('b', 'other', 'file', 1, 1)`);
      const revise = async (version: number, base: number | null) =>
        db.run(
          `INSERT INTO artifact_revisions
          (id, artifact_id, version, title, type, mime_type, content_text, base_version, created_at)
          VALUES (?, 'a', ?, ?, 'web', 'text/html', ?, ?, 1)`,
          `r${version}`,
          version,
          `title ${version}`,
          `<p>${version}</p>`,
          base,
        );
      const share = async (id: string, version: number, hash: string) =>
        db.run(
          "INSERT INTO artifact_shares (artifact_id, version, token_hash, binding_id, updated_at) VALUES (?, ?, ?, 'binding', 1)",
          id,
          version,
          hash,
        );
      await revise(1, null);
      await expect(share("b", 1, "other")).rejects.toThrow();
      await expect(share("a", 2, "future")).rejects.toThrow();
      await share("a", 1, "digest");
      await db.run(`INSERT INTO artifact_revisions
        (id, artifact_id, version, title, type, mime_type, r2_key, created_at)
        VALUES ('other', 'b', 1, 'other', 'file', 'application/octet-stream', 'artifacts/b/blob', 1)`);
      await expect(share("b", 1, "digest")).rejects.toThrow();
      await expect(revise(2, null)).rejects.toThrow();
      await expect(revise(2, 2)).rejects.toThrow();
      await expect(revise(3, 2)).rejects.toThrow();
      await revise(2, 1);
      await revise(3, 1);
      await expect(share("a", 2, "duplicate")).rejects.toThrow();
      await db.run(
        "UPDATE artifacts SET current_version = 3, share_epoch = 1, title = 'title 3' WHERE id = 'a'",
      );
      await initializeSchema(db);
      await seedDatabase(db, 2000);
      expect(
        await db.all(`SELECT a.current_version, a.share_epoch, r.version, r.title, r.content_text
        FROM artifact_shares s JOIN artifacts a ON s.artifact_id = a.id
        JOIN artifact_revisions r ON r.artifact_id = s.artifact_id AND r.version = s.version`),
      ).toEqual([
        {
          current_version: 3,
          share_epoch: 1,
          version: 1,
          title: "title 1",
          content_text: "<p>1</p>",
        },
      ]);
    });
  });
});
