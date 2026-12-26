import type { SqliteExecutor } from "../sqlite";

const upsertFts = async (db: SqliteExecutor, id: string, content: string): Promise<void> => {
  await db.run(`DELETE FROM moment_fts WHERE moment_id = ?`, id);
  await db.run(`INSERT INTO moment_fts (moment_id, content) VALUES (?, ?)`, id, content);
};

export const removeMomentFts = async (db: SqliteExecutor, id: string): Promise<void> => {
  await db.run(`DELETE FROM moment_fts WHERE moment_id = ?`, id);
};

export const rebuildMomentFts = async (db: SqliteExecutor, momentId: string): Promise<void> => {
  const row = await db.get<{
    id: string;
    content: string;
    deleted_at: number | null;
    thread_title: string | null;
  }>(
    `SELECT e.id, e.content, e.deleted_at, t.title AS thread_title
       FROM moments e
       LEFT JOIN threads t ON t.id = e.thread_id AND t.deleted_at IS NULL
      WHERE e.id = ?`,
    momentId,
  );
  if (!row || row.deleted_at !== null) {
    await removeMomentFts(db, momentId);
    return;
  }
  const tags = await db.all<{ name: string }>(
    `SELECT tg.name
       FROM moment_tags et
       JOIN tags tg ON tg.id = et.tag_id
      WHERE et.moment_id = ?`,
    momentId,
  );
  const attachments = await db.all<{
    filename: string | null;
    title: string | null;
    domain: string | null;
    url: string | null;
  }>(`SELECT filename, title, domain, url FROM moment_attachments WHERE moment_id = ?`, momentId);
  const text = [
    row.content,
    row.thread_title ?? "",
    ...tags.map((t) => t.name),
    ...attachments.flatMap((a) => [a.filename ?? "", a.title ?? "", a.domain ?? "", a.url ?? ""]),
  ]
    .filter(Boolean)
    .join(" ");
  await upsertFts(db, momentId, text);
};
