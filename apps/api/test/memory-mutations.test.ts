import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createMemoryFolder,
  deleteMemoryFile,
  getMemoryFile,
  SOUL_PATH,
  MEMORY_INDEX_PATH,
  PROFILE_PATH,
  saveMemoryFileByUser,
  writeMemoryFile,
} from "../src/durable/repos/memory";
import type { SqliteDatabase } from "../src/durable/sqlite";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken } from "../src/lib/session";
import { generateDailyBriefing } from "../src/agent/daily";
import { buildProfileMarkdown, formatProfileContext } from "@shiguang/shared/profile";
import { readProfile } from "../src/domains/memory";

const bindings = env as unknown as Env;
const path = "topics/note.md";
const now = Date.parse("2026-12-20T10:00:00Z");
const withDatabase = (test: (db: SqliteDatabase) => Promise<void>) =>
  runInDurableObject(getHub(bindings), async (instance, state) => {
    await instance.bootstrap();
    await test(new DurableObjectSqliteDatabase(state.storage));
  });

beforeEach(async () => {
  await reset();
});

describe("Memory mutations", () => {
  it("reads a fresh PROFILE.md for both briefings and respects cleared interests", async () => {
    await withDatabase(async (db) => {
      const payloads: string[] = [];
      const guard = {
        text: async (_scope: string, _system: string, payload: string) => {
          payloads.push(payload);
          return JSON.stringify({
            title: "简报",
            summary: "要点",
            sections: [],
            highlights: ["要点"],
          });
        },
      };
      for (const [index, period] of (["morning", "evening"] as const).entries()) {
        const interests = index ? [] : ["阅读", "摄影"];
        const body =
          buildProfileMarkdown({ introduction: "喜欢散步", interests }) + "\n- 偶尔出游\n";
        await db.transaction((tx) =>
          saveMemoryFileByUser(
            tx,
            {
              path: PROFILE_PATH,
              contentMd: body,
              expectedVersion: index + 1,
            },
            now + index,
          ),
        );
        const snapshot = await readProfile(db);
        expect(snapshot).toMatchObject({ version: index + 2, interests });
        await generateDailyBriefing(
          { db, isMock: false, guard },
          {
            date: "2026-12-20",
            period,
            botName: "拾光",
            preference: period,
            recentMoments: [],
            tasks: [],
            routines: [],
            memoryIndex: "",
          },
        );
        const payload = JSON.parse(payloads[index]!);
        expect(payload).toMatchObject({
          profile_version: index + 2,
          profile: formatProfileContext(snapshot),
          period,
          preference: period,
        });
        expect(payload).not.toHaveProperty("focus_areas");
        if (index) expect(payload.profile).not.toContain("摄影");
        else expect(payload.profile).toContain("摄影");
      }
    });
  });

  it("records explicit user saves but skips identical Bot writes and rejects stale baselines", async () => {
    await withDatabase(async (db) => {
      const content = "# Notes\nOriginal";
      const bot = (body: string, expected?: number) =>
        db.transaction((tx) =>
          writeMemoryFile(
            tx,
            { path, content_md: body, expected_version: expected },
            "agent",
            "run_a",
            now,
          ),
        );
      expect(await bot(content, 1)).toMatchObject({ status: "conflict", version: 0 });
      expect(await bot(content)).toEqual({ status: "written", path, version: 1 });
      const first = (await getMemoryFile(db, path))!;
      expect(first.source).toMatchObject({ actor: "agent", run_id: "run_a" });
      expect(await bot(content, 1)).toEqual({ status: "unchanged", path, version: 1 });
      expect(await getMemoryFile(db, path)).toEqual(first);

      const saved = await db.transaction((tx) =>
        saveMemoryFileByUser(
          tx,
          { path, contentMd: first.content_md, expectedVersion: 1 },
          now + 1,
        ),
      );
      expect(saved).toMatchObject({
        file: { version: 2, source: { actor: "user", run_id: null } },
      });
      const second = (await getMemoryFile(db, path))!;
      expect(second.revisions).toMatchObject([
        { prev_md: first.content_md, next_md: second.content_md, source_run_id: null },
        { prev_md: null, next_md: first.content_md, source_run_id: "run_a" },
      ]);
      expect(await bot(content)).toMatchObject({ status: "conflict", expected_version: null });
      expect(await bot(content, 1)).toMatchObject({ status: "conflict", version: 2 });
      expect(await bot(content, 2)).toEqual({ status: "unchanged", path, version: 2 });
      expect(await getMemoryFile(db, path)).toEqual(second);
      expect(await db.all("SELECT title, content FROM memory_fts WHERE path = ?", path)).toEqual([
        { title: "Notes", content: second.content_md },
      ]);
    });
  });

  it("restricts manual creation to existing topic folders and protects core files", async () => {
    await withDatabase(async (db) => {
      const save = (name: string, expectedVersion = 0) =>
        db.transaction((tx) =>
          saveMemoryFileByUser(tx, { path: name, contentMd: "draft", expectedVersion }, now),
        );
      await expect(save(path)).rejects.toThrow("文件夹不存在");
      await expect(save(path, 1)).rejects.toThrow("记忆文件不存在");
      for (const name of ["root.md", "instructions/extra.md", "topics//note.md"]) {
        await expect(save(name)).rejects.toThrow("请在主题文件夹中新建文件");
      }
      for (const name of [PROFILE_PATH, MEMORY_INDEX_PATH, SOUL_PATH]) {
        await expect(
          db.transaction((tx) => deleteMemoryFile(tx, name, "user", null, now, 1)),
        ).rejects.toThrow("不能删除");
      }
      await createMemoryFolder(db, "topics", now);
      expect(await save(path)).toMatchObject({ file: { version: 1, title: "note" } });
      expect(await save(path)).toMatchObject({ conflict: { version: 1 } });
    });
  });

  it("keeps the file, FTS and revision history in sync through conflicts, deletion and recreation", async () => {
    await withDatabase(async (db) => {
      await createMemoryFolder(db, "topics", now);
      const save = (body: string, time: number) =>
        db.transaction((tx) =>
          saveMemoryFileByUser(tx, { path, contentMd: body, expectedVersion: 0 }, time),
        );
      await save("old", now);
      const remove = (version: number) =>
        db.transaction((tx) => deleteMemoryFile(tx, path, "agent", "run_b", now + 2, version));
      const update = await db.transaction((tx) =>
        writeMemoryFile(
          tx,
          { path, content_md: "new", title: "Edited", expected_version: 1 },
          "dreaming",
          "run_a",
          now + 1,
        ),
      );
      expect(update).toMatchObject({ status: "written", version: 2 });
      const current = (await getMemoryFile(db, path))!;
      expect(await remove(1)).toMatchObject({ status: "conflict", version: 2 });
      expect(await getMemoryFile(db, path)).toEqual(current);
      expect(await db.all("SELECT title, content FROM memory_fts WHERE path = ?", path)).toEqual([
        { title: "Edited", content: current.content_md },
      ]);
      expect(await remove(2)).toEqual({ status: "deleted", path });
      expect(await remove(2)).toEqual({ status: "missing", path });
      expect(await db.all("SELECT path FROM memory_fts WHERE path = ?", path)).toEqual([]);
      expect(await save("recreated", now + 3)).toMatchObject({ file: { version: 3 } });
      expect(await remove(1)).toMatchObject({ status: "conflict", version: 3 });
      const recreated = (await getMemoryFile(db, path))!;
      expect(recreated.revisions).toHaveLength(4);
      expect(recreated.revisions[1]).toMatchObject({
        prev_md: current.content_md,
        next_md: null,
        source_run_id: "run_b",
      });
    });
  });

  it("requires the displayed version on HTTP DELETE and reports conflicts as 409", async () => {
    const hub = getHub(bindings);
    const token = await issueSessionToken(
      bindings.SESSION_SECRET!,
      await hub.currentSessionVersion(),
    );
    const remove = (version: string, name = path) =>
      app.request(
        `/api/memories/file?path=${encodeURIComponent(name)}${version && `&expected_version=${version}`}`,
        { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
        bindings,
      );
    await hub.createFolder("topics");
    await hub.saveMemory({ path, content_md: "first", expected_version: 0 });
    await hub.saveMemory({ path, content_md: "second", expected_version: 1 });
    for (const version of ["", "0", "-1", "1.5", "abc"])
      expect((await remove(version)).status).toBe(400);
    expect((await remove("1", PROFILE_PATH)).status).toBe(400);
    const stale = await remove("1");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
    expect(await hub.memoryFile(path)).toMatchObject({
      version: 2,
      content_md: expect.stringContaining("second"),
    });
    expect(await (await remove("2")).json()).toEqual({ ok: true });
    expect(await hub.memoryFile(path)).toBeNull();
    expect((await remove("2")).status).toBe(404);
  });
});
