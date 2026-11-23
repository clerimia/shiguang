import type { CorridorAtom, CorridorThread } from "@shiguang/shared";
import { ftsPhrase, isFtsQueryUsable, newId, toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";

interface AtomRow extends Record<string, SqlStorageValue> {
  id: string;
  root_id: string | null;
  content: string;
  image_r2_key: string | null;
  handed_off_at: number | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  reply_count: number;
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

const upsertFts = (sql: SqlStorage, id: string, content: string): void => {
  sql.exec(`DELETE FROM corridor_fts WHERE atom_id = ?`, id);
  sql.exec(`INSERT INTO corridor_fts (atom_id, content) VALUES (?, ?)`, id, content);
};

const removeFts = (sql: SqlStorage, id: string): void => {
  sql.exec(`DELETE FROM corridor_fts WHERE atom_id = ?`, id);
};

export interface CorridorListInput {
  q?: string;
  cursor?: string;
  limit?: number;
  ftsVirtual: boolean;
}

export const listAtoms = (
  sql: SqlStorage,
  input: CorridorListInput,
): { items: CorridorAtom[]; next_cursor: string | null } => {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const cursorMs = input.cursor ? Date.parse(input.cursor) : null;
  const query = input.q?.trim() ?? "";

  const select = `SELECT a.*,
      (SELECT COUNT(*) FROM corridor_atoms r
        WHERE r.root_id = a.id AND r.deleted_at IS NULL) AS reply_count
    FROM corridor_atoms a
    WHERE a.root_id IS NULL AND a.deleted_at IS NULL`;

  const run = (searchClause: string, searchParams: Array<string | number>): AtomRow[] => {
    const params: Array<string | number | null> = [];
    let where = select;
    if (cursorMs !== null) {
      where += ` AND a.created_at < ?`;
      params.push(cursorMs);
    }
    if (searchClause) {
      where += ` AND ${searchClause}`;
      params.push(...searchParams);
    }
    where += ` ORDER BY a.created_at DESC LIMIT ?`;
    params.push(limit + 1);
    return sql.exec<AtomRow>(where, ...params).toArray();
  };

  let rows: AtomRow[] = [];
  if (query) {
    if (input.ftsVirtual && isFtsQueryUsable(query)) {
      try {
        rows = run(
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
      rows = run(
        `(a.content LIKE ? ESCAPE '\\' OR EXISTS (
            SELECT 1 FROM corridor_atoms r
             WHERE r.root_id = a.id AND r.deleted_at IS NULL AND r.content LIKE ? ESCAPE '\\'
          ))`,
        [like, like],
      );
    }
  } else {
    rows = run("", []);
  }

  const page = rows.slice(0, limit);
  const nextCursor =
    rows.length > limit && page.length > 0 ? toIso(page[page.length - 1]!.created_at) : null;
  return { items: page.map(mapAtom), next_cursor: nextCursor };
};

export const getAtomRow = (sql: SqlStorage, id: string): AtomRow | null =>
  sql.exec<AtomRow>(`SELECT * FROM corridor_atoms WHERE id = ?`, id).toArray()[0] ?? null;

export const getRootAtom = (sql: SqlStorage, id: string): AtomRow | null =>
  sql
    .exec<AtomRow>(
      `SELECT a.*,
          (SELECT COUNT(*) FROM corridor_atoms r
            WHERE r.root_id = a.id AND r.deleted_at IS NULL) AS reply_count
        FROM corridor_atoms a
        WHERE a.id = ? AND a.root_id IS NULL AND a.deleted_at IS NULL`,
      id,
    )
    .toArray()[0] ?? null;

export const createAtom = (
  sql: SqlStorage,
  input: { content: string; imageR2Key?: string },
  now: number,
): CorridorAtom => {
  const id = newId("atom");
  sql.exec(
    `INSERT INTO corridor_atoms
      (id, root_id, content, image_r2_key, handed_off_at, deleted_at, created_at, updated_at)
     VALUES (?, NULL, ?, ?, NULL, NULL, ?, ?)`,
    id,
    input.content,
    input.imageR2Key ?? null,
    now,
    now,
  );
  upsertFts(sql, id, input.content);
  return mapAtom(getRootAtom(sql, id)!);
};

export const createReply = (
  sql: SqlStorage,
  rootId: string,
  input: { content: string; imageR2Key?: string },
  now: number,
): CorridorAtom | null => {
  if (!getRootAtom(sql, rootId)) return null;
  const id = newId("atom");
  sql.exec(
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
  upsertFts(sql, id, input.content);
  const row = sql.exec<AtomRow>(`SELECT * FROM corridor_atoms WHERE id = ?`, id).toArray()[0]!;
  return mapAtom(row);
};

export const updateAtom = (
  sql: SqlStorage,
  id: string,
  content: string,
  now: number,
): CorridorAtom | null => {
  const row = getAtomRow(sql, id);
  if (!row || row.deleted_at !== null) return null;
  sql.exec(`UPDATE corridor_atoms SET content = ?, updated_at = ? WHERE id = ?`, content, now, id);
  upsertFts(sql, id, content);
  const updated = getRootAtom(sql, id);
  if (updated) return mapAtom(updated);
  return mapAtom(getAtomRow(sql, id)!);
};

export const deleteAtom = (sql: SqlStorage, id: string, now: number): boolean => {
  const row = getAtomRow(sql, id);
  if (!row || row.deleted_at !== null) return false;
  if (row.root_id === null) {
    const replies = sql
      .exec<{ id: string }>(
        `SELECT id FROM corridor_atoms WHERE root_id = ? AND deleted_at IS NULL`,
        id,
      )
      .toArray();
    sql.exec(
      `UPDATE corridor_atoms SET deleted_at = ?, updated_at = ? WHERE root_id = ? AND deleted_at IS NULL`,
      now,
      now,
      id,
    );
    for (const reply of replies) removeFts(sql, reply.id);
  }
  sql.exec(`UPDATE corridor_atoms SET deleted_at = ?, updated_at = ? WHERE id = ?`, now, now, id);
  removeFts(sql, id);
  return true;
};

export const getThread = (sql: SqlStorage, rootId: string): CorridorThread | null => {
  const root = getRootAtom(sql, rootId);
  if (!root) return null;
  const replies = sql
    .exec<AtomRow>(
      `SELECT * FROM corridor_atoms
        WHERE root_id = ? AND deleted_at IS NULL ORDER BY created_at ASC`,
      rootId,
    )
    .toArray()
    .map(mapAtom);
  return { root: mapAtom(root), replies };
};

export const markHandedOff = (sql: SqlStorage, rootIds: string[], now: number): void => {
  for (const id of rootIds) {
    sql.exec(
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

export const getHandoffBundle = (sql: SqlStorage, rootIds: string[]): HandoffBundleItem[] => {
  const bundles: HandoffBundleItem[] = [];
  for (const rootId of rootIds) {
    const thread = getThread(sql, rootId);
    if (!thread) continue;
    const start = Date.parse(thread.root.created_at) - 2 * 60 * 60 * 1000;
    const lastReply = thread.replies.at(-1);
    const end =
      (lastReply ? Date.parse(lastReply.created_at) : Date.parse(thread.root.created_at)) +
      2 * 60 * 60 * 1000;
    const excluded = new Set([rootId, ...thread.replies.map((reply) => reply.id)]);
    const rows = sql
      .exec<AtomRow>(
        `SELECT * FROM corridor_atoms
          WHERE deleted_at IS NULL AND created_at BETWEEN ? AND ?
          ORDER BY created_at ASC LIMIT 80`,
        start,
        end,
      )
      .toArray()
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

export const corridorAtomsSince = (sql: SqlStorage, sinceMs: number, limit = 120): CorridorAtom[] =>
  sql
    .exec<AtomRow>(
      `SELECT * FROM corridor_atoms
        WHERE deleted_at IS NULL AND created_at > ?
        ORDER BY created_at ASC LIMIT ?`,
      sinceMs,
      limit,
    )
    .toArray()
    .map(mapAtom);
