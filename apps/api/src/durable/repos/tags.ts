import {
  newId,
  toIso,
  type Tag,
  type CreateTagRequest,
  type UpdateTagRequest,
} from "@shiguang/shared";
import { rebuildMomentFts } from "./moment-index";
import type { SqliteExecutor } from "../sqlite";

interface TagRow {
  id: string;
  name: string;
  color_token: string | null;
  created_at: number;
  count?: number;
}

export const normalizeTagName = (raw: string): string =>
  raw.trim().replace(/^#+/, "").trim().slice(0, 40);

const dedupeStrings = (items: string[], max = 20): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const normalized = item.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= max) break;
  }
  return out;
};

const ensureTagId = async (
  db: SqliteExecutor,
  rawName: string,
  now: number,
): Promise<string | null> => {
  const name = normalizeTagName(rawName);
  if (!name) return null;
  const existing = await db.get<{ id: string }>(`SELECT id FROM tags WHERE name = ?`, name);
  if (existing) return existing.id;
  const id = newId("tag");
  await db.run(
    `INSERT OR IGNORE INTO tags (id, name, color_token, created_at) VALUES (?, ?, NULL, ?)`,
    id,
    name,
    now,
  );
  const resolved = await db.get<{ id: string }>(`SELECT id FROM tags WHERE name = ?`, name);
  return resolved?.id ?? id;
};

export const replaceMomentTags = async (
  db: SqliteExecutor,
  momentId: string,
  tagNames: string[],
  now: number,
): Promise<void> => {
  await db.run(`DELETE FROM moment_tags WHERE moment_id = ?`, momentId);
  const deduped = dedupeStrings(tagNames.map(normalizeTagName), 20);
  for (const name of deduped) {
    const tagId = await ensureTagId(db, name, now);
    if (tagId) {
      await db.run(
        `INSERT OR IGNORE INTO moment_tags (moment_id, tag_id) VALUES (?, ?)`,
        momentId,
        tagId,
      );
    }
  }
};

const mapTag = (row: TagRow): Tag => ({
  id: row.id,
  name: row.name,
  color_token: row.color_token,
  ...(row.count !== undefined ? { count: Number(row.count) } : {}),
  created_at: toIso(row.created_at)!,
});

export const listTags = async (db: SqliteExecutor): Promise<Tag[]> => {
  const rows = await db.all<TagRow>(
    `SELECT tg.*,
            (SELECT COUNT(*)
               FROM moment_tags et
               JOIN moments e ON e.id = et.moment_id
              WHERE et.tag_id = tg.id AND e.deleted_at IS NULL) AS count
       FROM tags tg
      ORDER BY count DESC, tg.name ASC`,
  );
  return rows.map(mapTag);
};

export const createTag = async (
  db: SqliteExecutor,
  input: CreateTagRequest,
  now: number,
): Promise<Tag> => {
  const name = normalizeTagName(input.name);
  const existing = await db.get<TagRow>(`SELECT * FROM tags WHERE name = ?`, name);
  if (existing) {
    if (input.color_token !== undefined && input.color_token !== existing.color_token) {
      await db.run(`UPDATE tags SET color_token = ? WHERE id = ?`, input.color_token, existing.id);
      existing.color_token = input.color_token;
    }
    const countRow = await db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM moment_tags et
         JOIN moments e ON e.id = et.moment_id
        WHERE et.tag_id = ? AND e.deleted_at IS NULL`,
      existing.id,
    );
    return mapTag({ ...existing, count: Number(countRow?.count ?? 0) });
  }
  const id = newId("tag");
  await db.run(
    `INSERT INTO tags (id, name, color_token, created_at) VALUES (?, ?, ?, ?)`,
    id,
    name,
    input.color_token ?? null,
    now,
  );
  const row = (await db.get<TagRow>(`SELECT * FROM tags WHERE id = ?`, id))!;
  return mapTag({ ...row, count: 0 });
};

export const updateTag = async (
  db: SqliteExecutor,
  tagId: string,
  input: UpdateTagRequest,
): Promise<Tag | null> => {
  const existing = await db.get<TagRow>(`SELECT * FROM tags WHERE id = ?`, tagId);
  if (!existing) return null;
  const nextName = input.name !== undefined ? normalizeTagName(input.name) : existing.name;
  const nextColor = input.color_token !== undefined ? input.color_token : existing.color_token;
  await db.run(
    `UPDATE tags SET name = ?, color_token = ? WHERE id = ?`,
    nextName,
    nextColor,
    tagId,
  );
  if (nextName !== existing.name) {
    const linked = await db.all<{ moment_id: string }>(
      `SELECT moment_id FROM moment_tags WHERE tag_id = ?`,
      tagId,
    );
    for (const item of linked) await rebuildMomentFts(db, item.moment_id);
  }
  const countRow = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM moment_tags et
       JOIN moments e ON e.id = et.moment_id
      WHERE et.tag_id = ? AND e.deleted_at IS NULL`,
    tagId,
  );
  const updated = (await db.get<TagRow>(`SELECT * FROM tags WHERE id = ?`, tagId))!;
  return mapTag({ ...updated, count: Number(countRow?.count ?? 0) });
};

export const deleteTag = async (db: SqliteExecutor, tagId: string): Promise<boolean> => {
  const existing = await db.get<TagRow>(`SELECT * FROM tags WHERE id = ?`, tagId);
  if (!existing) return false;
  const linked = await db.all<{ moment_id: string }>(
    `SELECT moment_id FROM moment_tags WHERE tag_id = ?`,
    tagId,
  );
  await db.run(`DELETE FROM moment_tags WHERE tag_id = ?`, tagId);
  await db.run(`DELETE FROM tags WHERE id = ?`, tagId);
  for (const item of linked) await rebuildMomentFts(db, item.moment_id);
  return true;
};
