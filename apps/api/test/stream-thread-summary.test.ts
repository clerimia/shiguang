import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { getStreamThreadDetail, listStreamThreads } from "../src/durable/repos/stream";
import type { Env } from "../src/env";

const withThreads = async (test: (db: DurableObjectSqliteDatabase) => Promise<void>) => {
  const { USER_HUB } = env as unknown as Env;
  await runInDurableObject(USER_HUB.get(USER_HUB.newUniqueId()), async (hub, state) => {
    await hub.bootstrap();
    await test(new DurableObjectSqliteDatabase(state.storage));
  });
};

it("preserves thread order, preview ties and the single-thread summary", async () => {
  await withThreads(async (db) => {
    expect(await listStreamThreads(db)).toEqual([]);
    await db.run(`INSERT INTO stream_threads (id, title, created_at, updated_at, deleted_at) VALUES
      ('empty', 'Empty', 1, 500, NULL), ('a', 'A', 2, 300, NULL),
      ('b', 'B', 3, 300, NULL), ('c', 'C', 4, 200, NULL),
      ('deleted', 'Deleted', 5, 600, 600), ('epoch', 'Epoch', 6, 100, NULL)`);
    await db.run(
      `INSERT INTO stream_entries
        (id, thread_id, content, happened_at, created_at, updated_at, deleted_at) VALUES
        ('empty-old', 'empty', 'deleted', 800, 8, 8, 9),
        ('a-old', 'a', 'older', 350, 9, 9, NULL),
        ('a-z', 'a', ?, 400, 7, 7, NULL), ('a-a', 'a', 'tie', 400, 8, 8, NULL),
        ('a-gone', 'a', 'gone', 700, 8, 8, 9), ('b-1', 'b', 'B', 400, 7, 7, NULL),
        ('c-1', 'c', 'C', 400, 7, 7, NULL), ('epoch-1', 'epoch', 'epoch', 0, 7, 7, NULL),
        ('other', NULL, 'unlinked', 900, 7, 7, NULL)`,
      `  城市\n\t ${"光".repeat(110)}  `,
    );

    const list = await listStreamThreads(db);
    expect(list.map((item) => item.id)).toEqual(["empty", "b", "a", "c", "epoch"]);
    expect(list[0]).toMatchObject({ entry_count: 0, latest_happened_at: null, latest_preview: "" });
    expect(list[2]).toMatchObject({
      entry_count: 3,
      latest_happened_at: new Date(400).toISOString(),
      latest_preview: `城市 ${"光".repeat(96)}…`,
    });
    expect(list[4]).toMatchObject({
      entry_count: 1,
      latest_happened_at: null,
      latest_preview: "epoch",
    });
    for (const item of list) {
      expect((await getStreamThreadDetail(db, item.id))?.thread).toEqual(item);
    }
  });
});

it("reads 100 thread summaries without issuing queries per thread", async () => {
  await withThreads(async (db) => {
    await db.run(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<100)
      INSERT INTO stream_threads (id, title, created_at, updated_at)
      SELECT printf('t%03d', i), 'Test', i, i FROM seq`);
    await db.run(`INSERT INTO stream_entries (id, thread_id, content, happened_at, created_at, updated_at)
      SELECT 'entry-' || id, id, id, created_at, created_at, updated_at FROM stream_threads`);
    const all = vi.spyOn(db, "all");
    const get = vi.spyOn(db, "get");
    const list = await listStreamThreads(db);
    expect(list).toHaveLength(100);
    expect(list.every((item) => item.entry_count === 1 && item.latest_preview === item.id)).toBe(
      true,
    );
    expect(all.mock.calls.length + get.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
