import type { StreamEntry, StreamThread } from "@shiguang/shared";
import { ftsPhrase, isFtsQueryUsable, newId, toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";
import type { SqliteExecutor, SqliteValue } from "../sqlite";

interface StreamRow {
  id: string;
  root_id: string | null;
  content: string;
  image_r2_key: string | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  reply_count?: number;
}

const imageUrl = (key: string | null): string | null => (key ? `/api/media/${key}` : null);

const mapEntry = (row: StreamRow): StreamEntry => ({
  id: row.id,
  root_id: row.root_id,
  content: row.content,
  image_url: imageUrl(row.image_r2_key),
  reply_count: Number(row.reply_count ?? 0),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const escapeLike = (value: string): string => value.replaceAll(/[%_\\]/g, "\\$&");

const upsertFts = async (db: SqliteExecutor, id: string, content: string): Promise<void> => {
  await db.run(`DELETE FROM stream_fts WHERE entry_id = ?`, id);
  await db.run(`INSERT INTO stream_fts (entry_id, content) VALUES (?, ?)`, id, content);
};

const removeFts = async (db: SqliteExecutor, id: string): Promise<void> => {
  await db.run(`DELETE FROM stream_fts WHERE entry_id = ?`, id);
};

export interface StreamListInput {
  q?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
  ftsVirtual: boolean;
}

export const listStreamEntries = async (
  db: SqliteExecutor,
  input: StreamListInput,
): Promise<{ items: StreamEntry[]; next_cursor: string | null }> => {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const cursorMs = input.cursor ? Date.parse(input.cursor) : null;
  const fromMs = input.from ? Date.parse(input.from) : NaN;
  const toMs = input.to ? Date.parse(input.to) : NaN;
  const query = input.q?.trim() ?? "";

  const select = `SELECT e.*,
      (SELECT COUNT(*) FROM stream_entries r
        WHERE r.root_id = e.id AND r.deleted_at IS NULL) AS reply_count
    FROM stream_entries e
    WHERE e.root_id IS NULL AND e.deleted_at IS NULL`;

  const run = async (
    searchClause: string,
    searchParams: Array<string | number>,
  ): Promise<StreamRow[]> => {
    const params: SqliteValue[] = [];
    let where = select;
    if (cursorMs !== null && !Number.isNaN(cursorMs)) {
      where += ` AND e.created_at < ?`;
      params.push(cursorMs);
    }
    if (!Number.isNaN(fromMs)) {
      where += ` AND e.created_at >= ?`;
      params.push(fromMs);
    }
    if (!Number.isNaN(toMs)) {
      where += ` AND e.created_at < ?`;
      params.push(toMs);
    }
    if (searchClause) {
      where += ` AND ${searchClause}`;
      params.push(...searchParams);
    }
    where += ` ORDER BY e.created_at DESC LIMIT ?`;
    params.push(limit + 1);
    return db.all<StreamRow>(where, ...params);
  };

  let rows: StreamRow[] = [];
  if (query) {
    if (input.ftsVirtual && isFtsQueryUsable(query)) {
      try {
        rows = await run(
          `e.id IN (
             SELECT COALESCE(c.root_id, c.id) FROM stream_entries c
              WHERE c.deleted_at IS NULL
                AND c.id IN (SELECT entry_id FROM stream_fts WHERE stream_fts MATCH ?)
           )`,
          [ftsPhrase(query)],
        );
      } catch (error) {
        console.warn("[shiguang] stream FTS query failed, falling back to LIKE", error);
      }
    }
    if (rows.length === 0) {
      const like = `%${escapeLike(query)}%`;
      rows = await run(
        `(e.content LIKE ? ESCAPE '\\' OR EXISTS (
            SELECT 1 FROM stream_entries r
             WHERE r.root_id = e.id AND r.deleted_at IS NULL AND r.content LIKE ? ESCAPE '\\'
          ))`,
        [like, like],
      );
    }
  } else {
    rows = await run("", []);
  }

  const page = rows.slice(0, limit);
  const nextCursor =
    rows.length > limit && page.length > 0 ? toIso(page[page.length - 1]!.created_at) : null;
  return { items: page.map(mapEntry), next_cursor: nextCursor };
};

export const getStreamEntryRow = async (
  db: SqliteExecutor,
  id: string,
): Promise<StreamRow | null> =>
  (await db.get<StreamRow>(`SELECT * FROM stream_entries WHERE id = ?`, id)) ?? null;

export const getRootStreamEntry = async (
  db: SqliteExecutor,
  id: string,
): Promise<StreamRow | null> =>
  (await db.get<StreamRow>(
    `SELECT e.*,
        (SELECT COUNT(*) FROM stream_entries r
          WHERE r.root_id = e.id AND r.deleted_at IS NULL) AS reply_count
      FROM stream_entries e
      WHERE e.id = ? AND e.root_id IS NULL AND e.deleted_at IS NULL`,
    id,
  )) ?? null;

export const createStreamEntry = async (
  db: SqliteExecutor,
  input: { content: string; imageR2Key?: string },
  now: number,
): Promise<StreamEntry> => {
  const id = newId("str");
  await db.run(
    `INSERT INTO stream_entries
      (id, root_id, content, image_r2_key, deleted_at, created_at, updated_at)
     VALUES (?, NULL, ?, ?, NULL, ?, ?)`,
    id,
    input.content,
    input.imageR2Key ?? null,
    now,
    now,
  );
  await upsertFts(db, id, input.content);
  return mapEntry((await getRootStreamEntry(db, id))!);
};

export const createStreamReply = async (
  db: SqliteExecutor,
  rootId: string,
  input: { content: string; imageR2Key?: string },
  now: number,
): Promise<StreamEntry | null> => {
  if (!(await getRootStreamEntry(db, rootId))) return null;
  const id = newId("str");
  await db.run(
    `INSERT INTO stream_entries
      (id, root_id, content, image_r2_key, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    id,
    rootId,
    input.content,
    input.imageR2Key ?? null,
    now,
    now,
  );
  await upsertFts(db, id, input.content);
  return mapEntry((await getStreamEntryRow(db, id))!);
};

export const updateStreamEntry = async (
  db: SqliteExecutor,
  id: string,
  content: string,
  now: number,
): Promise<StreamEntry | null> => {
  const row = await getStreamEntryRow(db, id);
  if (!row || row.deleted_at !== null) return null;
  await db.run(
    `UPDATE stream_entries SET content = ?, updated_at = ? WHERE id = ?`,
    content,
    now,
    id,
  );
  await upsertFts(db, id, content);
  const updatedRoot = await getRootStreamEntry(db, id);
  if (updatedRoot) return mapEntry(updatedRoot);
  return mapEntry((await getStreamEntryRow(db, id))!);
};

export const deleteStreamEntry = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<boolean> => {
  const row = await getStreamEntryRow(db, id);
  if (!row || row.deleted_at !== null) return false;
  if (row.root_id === null) {
    const replies = await db.all<{ id: string }>(
      `SELECT id FROM stream_entries WHERE root_id = ? AND deleted_at IS NULL`,
      id,
    );
    await db.run(
      `UPDATE stream_entries SET deleted_at = ?, updated_at = ? WHERE root_id = ? AND deleted_at IS NULL`,
      now,
      now,
      id,
    );
    for (const reply of replies) await removeFts(db, reply.id);
  }
  await db.run(
    `UPDATE stream_entries SET deleted_at = ?, updated_at = ? WHERE id = ?`,
    now,
    now,
    id,
  );
  await removeFts(db, id);
  return true;
};

export const getStreamThread = async (
  db: SqliteExecutor,
  rootId: string,
): Promise<StreamThread | null> => {
  const root = await getRootStreamEntry(db, rootId);
  if (!root) return null;
  const replies = await db.all<StreamRow>(
    `SELECT * FROM stream_entries
      WHERE root_id = ? AND deleted_at IS NULL ORDER BY created_at ASC`,
    rootId,
  );
  return { root: mapEntry(root), replies: replies.map(mapEntry) };
};

export interface NeighborSlice {
  id: string;
  root_id: string | null;
  content: string;
  created_at: string;
}

export interface StreamHandoffBundleItem {
  root: StreamEntry;
  replies: StreamEntry[];
  neighbors: NeighborSlice[];
}

export const getStreamHandoffBundle = async (
  db: SqliteExecutor,
  rootIds: string[],
): Promise<StreamHandoffBundleItem[]> => {
  const bundles: StreamHandoffBundleItem[] = [];
  for (const rootId of rootIds) {
    const thread = await getStreamThread(db, rootId);
    if (!thread) continue;
    const start = Date.parse(thread.root.created_at) - 2 * 60 * 60 * 1000;
    const lastReply = thread.replies.at(-1);
    const end =
      (lastReply ? Date.parse(lastReply.created_at) : Date.parse(thread.root.created_at)) +
      2 * 60 * 60 * 1000;
    const excluded = new Set([rootId, ...thread.replies.map((reply) => reply.id)]);
    const rows = (
      await db.all<StreamRow>(
        `SELECT * FROM stream_entries
          WHERE deleted_at IS NULL AND created_at BETWEEN ? AND ?
          ORDER BY created_at ASC LIMIT 80`,
        start,
        end,
      )
    )
      .filter((row) => !excluded.has(row.id))
      .slice(0, 24);
    bundles.push({
      root: thread.root,
      replies: thread.replies,
      neighbors: rows.map((row) => ({
        id: row.id,
        root_id: row.root_id,
        content: truncate(row.content, 240),
        created_at: toIso(row.created_at)!,
      })),
    });
  }
  return bundles;
};

