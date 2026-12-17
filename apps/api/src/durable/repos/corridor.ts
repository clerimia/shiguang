import type { CorridorAtom, CorridorThread } from "@shiguang/shared";
import { ftsPhrase, isFtsQueryUsable, newId, toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";
import type { SqliteExecutor, SqliteValue } from "../sqlite";

interface AtomRow {
  id: string;
  root_id: string | null;
  content: string;
  image_r2_key: string | null;
  handed_off_at: number | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  reply_count?: number;
}

const imageUrl = (key: string | null): string | null => (key ? `/api/media/${key}` : null);

const mapAtom = (row: AtomRow): CorridorAtom => ({
  id: row.id,
  root_id: row.root_id,
  content: row.content,
  image_url: imageUrl(row.image_r2_key),
  reply_count: row.reply_count ?? 0,
  is_handoff_linked: row.handed_off_at !== null,
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const escapeLike = (value: string): string => value.replaceAll(/[%_\\]/g, "\\$&");

const upsertFts = async (db: SqliteExecutor, id: string, content: string): Promise<void> => {
  await db.run(`DELETE FROM corridor_fts WHERE atom_id = ?`, id);
  await db.run(`INSERT INTO corridor_fts (atom_id, content) VALUES (?, ?)`, id, content);
};

const removeFts = async (db: SqliteExecutor, id: string): Promise<void> => {
  await db.run(`DELETE FROM corridor_fts WHERE atom_id = ?`, id);
};

export interface CorridorListInput {
  q?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
  ftsVirtual: boolean;
}

export const listAtoms = async (
  db: SqliteExecutor,
  input: CorridorListInput,
): Promise<{ items: CorridorAtom[]; next_cursor: string | null }> => {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const cursorMs = input.cursor ? Date.parse(input.cursor) : null;
  const fromMs = input.from ? Date.parse(input.from) : NaN;
  const toMs = input.to ? Date.parse(input.to) : NaN;
  const query = input.q?.trim() ?? "";

  const select = `SELECT a.*,
      (SELECT COUNT(*) FROM corridor_atoms r
        WHERE r.root_id = a.id AND r.deleted_at IS NULL) AS reply_count
    FROM corridor_atoms a
    WHERE a.root_id IS NULL AND a.deleted_at IS NULL`;

  const run = async (
    searchClause: string,
    searchParams: Array<string | number>,
  ): Promise<AtomRow[]> => {
    const params: SqliteValue[] = [];
    let where = select;
    if (cursorMs !== null) {
      where += ` AND a.created_at < ?`;
      params.push(cursorMs);
    }
    if (!Number.isNaN(fromMs)) {
      where += ` AND a.created_at >= ?`;
      params.push(fromMs);
    }
    if (!Number.isNaN(toMs)) {
      where += ` AND a.created_at < ?`;
      params.push(toMs);
    }
    if (searchClause) {
      where += ` AND ${searchClause}`;
      params.push(...searchParams);
    }
    where += ` ORDER BY a.created_at DESC LIMIT ?`;
    params.push(limit + 1);
    return db.all<AtomRow>(where, ...params);
  };

  let rows: AtomRow[] = [];
  if (query) {
    if (input.ftsVirtual && isFtsQueryUsable(query)) {
      try {
        rows = await run(
          `a.id IN (
             SELECT COALESCE(c.root_id, c.id) FROM corridor_atoms c
              WHERE c.deleted_at IS NULL
                AND c.id IN (SELECT atom_id FROM corridor_fts WHERE corridor_fts MATCH ?)
           )`,
          [ftsPhrase(query)],
        );
      } catch (error) {
        console.warn("[shiguang] FTS query failed, falling back to LIKE", error);
      }
    }
    if (rows.length === 0) {
      const like = `%${escapeLike(query)}%`;
      rows = await run(
        `(a.content LIKE ? ESCAPE '\\' OR EXISTS (
            SELECT 1 FROM corridor_atoms r
             WHERE r.root_id = a.id AND r.deleted_at IS NULL AND r.content LIKE ? ESCAPE '\\'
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
  return { items: page.map(mapAtom), next_cursor: nextCursor };
};

export const getAtomRow = async (db: SqliteExecutor, id: string): Promise<AtomRow | null> =>
  (await db.get<AtomRow>(`SELECT * FROM corridor_atoms WHERE id = ?`, id)) ?? null;

export const getRootAtom = async (db: SqliteExecutor, id: string): Promise<AtomRow | null> =>
  (await db.get<AtomRow>(
    `SELECT a.*,
        (SELECT COUNT(*) FROM corridor_atoms r
          WHERE r.root_id = a.id AND r.deleted_at IS NULL) AS reply_count
      FROM corridor_atoms a
      WHERE a.id = ? AND a.root_id IS NULL AND a.deleted_at IS NULL`,
    id,
  )) ?? null;

export const createAtom = async (
  db: SqliteExecutor,
  input: { content: string; imageR2Key?: string },
  now: number,
): Promise<CorridorAtom> => {
  const id = newId("atom");
  await db.run(
    `INSERT INTO corridor_atoms
      (id, root_id, content, image_r2_key, handed_off_at, deleted_at, created_at, updated_at)
     VALUES (?, NULL, ?, ?, NULL, NULL, ?, ?)`,
    id,
    input.content,
    input.imageR2Key ?? null,
    now,
    now,
  );
  await upsertFts(db, id, input.content);
  return mapAtom((await getRootAtom(db, id))!);
};

export const createReply = async (
  db: SqliteExecutor,
  rootId: string,
  input: { content: string; imageR2Key?: string },
  now: number,
): Promise<CorridorAtom | null> => {
  if (!(await getRootAtom(db, rootId))) return null;
  const id = newId("atom");
  await db.run(
    `INSERT INTO corridor_atoms
      (id, root_id, content, image_r2_key, handed_off_at, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
    id,
    rootId,
    input.content,
    input.imageR2Key ?? null,
    now,
    now,
  );
  await upsertFts(db, id, input.content);
  const row = (await db.get<AtomRow>(`SELECT * FROM corridor_atoms WHERE id = ?`, id))!;
  return mapAtom(row);
};

export const updateAtom = async (
  db: SqliteExecutor,
  id: string,
  content: string,
  now: number,
): Promise<CorridorAtom | null> => {
  const row = await getAtomRow(db, id);
  if (!row || row.deleted_at !== null) return null;
  await db.run(
    `UPDATE corridor_atoms SET content = ?, updated_at = ? WHERE id = ?`,
    content,
    now,
    id,
  );
  await upsertFts(db, id, content);
  const updated = await getRootAtom(db, id);
  if (updated) return mapAtom(updated);
  return mapAtom((await getAtomRow(db, id))!);
};

export const deleteAtom = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<boolean> => {
  const row = await getAtomRow(db, id);
  if (!row || row.deleted_at !== null) return false;
  if (row.root_id === null) {
    const replies = await db.all<{ id: string }>(
      `SELECT id FROM corridor_atoms WHERE root_id = ? AND deleted_at IS NULL`,
      id,
    );
    await db.run(
      `UPDATE corridor_atoms SET deleted_at = ?, updated_at = ? WHERE root_id = ? AND deleted_at IS NULL`,
      now,
      now,
      id,
    );
    for (const reply of replies) await removeFts(db, reply.id);
  }
  await db.run(
    `UPDATE corridor_atoms SET deleted_at = ?, updated_at = ? WHERE id = ?`,
    now,
    now,
    id,
  );
  await removeFts(db, id);
  return true;
};

export const getThread = async (
  db: SqliteExecutor,
  rootId: string,
): Promise<CorridorThread | null> => {
  const root = await getRootAtom(db, rootId);
  if (!root) return null;
  const replies = await db.all<AtomRow>(
    `SELECT * FROM corridor_atoms
      WHERE root_id = ? AND deleted_at IS NULL ORDER BY created_at ASC`,
    rootId,
  );
  return { root: mapAtom(root), replies: replies.map(mapAtom) };
};

export const markHandedOff = async (
  db: SqliteExecutor,
  rootIds: string[],
  now: number,
): Promise<void> => {
  for (const id of rootIds) {
    await db.run(
      `UPDATE corridor_atoms SET handed_off_at = ?, updated_at = ? WHERE id = ? AND root_id IS NULL`,
      now,
      now,
      id,
    );
  }
};

export interface NeighborSlice {
  id: string;
  root_id: string | null;
  content: string;
  created_at: string;
}

export interface HandoffBundleItem {
  root: CorridorAtom;
  replies: CorridorAtom[];
  neighbors: NeighborSlice[];
}

export const getHandoffBundle = async (
  db: SqliteExecutor,
  rootIds: string[],
): Promise<HandoffBundleItem[]> => {
  const bundles: HandoffBundleItem[] = [];
  for (const rootId of rootIds) {
    const thread = await getThread(db, rootId);
    if (!thread) continue;
    const start = Date.parse(thread.root.created_at) - 2 * 60 * 60 * 1000;
    const lastReply = thread.replies.at(-1);
    const end =
      (lastReply ? Date.parse(lastReply.created_at) : Date.parse(thread.root.created_at)) +
      2 * 60 * 60 * 1000;
    const excluded = new Set([rootId, ...thread.replies.map((reply) => reply.id)]);
    const rows = (
      await db.all<AtomRow>(
        `SELECT * FROM corridor_atoms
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

export const corridorAtomsSince = async (
  db: SqliteExecutor,
  sinceMs: number,
  limit = 120,
): Promise<CorridorAtom[]> => {
  const rows = await db.all<AtomRow>(
    `SELECT * FROM corridor_atoms
      WHERE deleted_at IS NULL AND created_at > ?
      ORDER BY created_at ASC LIMIT ?`,
    sinceMs,
    limit,
  );
  return rows.map(mapAtom);
};
