import { newId } from "@shiguang/shared";
import type { SqliteExecutor } from "../sqlite";
import { rebuildMomentFts } from "./moment-index";
import { getMoment, type AttachmentRow, type MomentRow } from "./moment-reads";
import { replaceMomentTags } from "./tags";
import { resolveOrCreateThreadId } from "./threads";

type AttachmentValues = Omit<AttachmentRow, "id" | "moment_id" | "sort_order" | "created_at">;

const insertMomentAttachments = async (
  db: SqliteExecutor,
  momentId: string,
  items: AttachmentValues[],
  now: number,
): Promise<Array<{ id: string; url: string }>> => {
  const linksToEnrich: Array<{ id: string; url: string }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const id = newId("att");
    await db.run(
      `INSERT INTO moment_attachments
        (id, moment_id, kind, r2_key, filename, mime_type, size_bytes, duration_ms,
         width, height, url, title, domain, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      momentId,
      item.kind,
      item.r2_key,
      item.filename,
      item.mime_type,
      item.size_bytes,
      item.duration_ms,
      item.width,
      item.height,
      item.url,
      item.title,
      item.domain,
      i,
      now,
    );
    if (item.kind === "link" && item.url && !item.title) {
      linksToEnrich.push({ id, url: item.url });
    }
  }
  return linksToEnrich;
};

const getMomentRow = async (db: SqliteExecutor, id: string): Promise<MomentRow | null> =>
  (await db.get<MomentRow>(`SELECT * FROM moments WHERE id = ?`, id)) ?? null;

/** Moment 领域纯 SQL 仓储，不依赖上层服务或生命周期编排模块。 */
export const momentRepo = {
  async findByClientEventId(
    db: SqliteExecutor,
    clientEventId: string,
  ): Promise<{ id: string; deleted_at: number | null } | null> {
    return (
      (await db.get<{ id: string; deleted_at: number | null }>(
        `SELECT id, deleted_at FROM moments WHERE client_event_id = ?`,
        clientEventId,
      )) ?? null
    );
  },
  getMomentRow,
  getMoment,
  resolveOrCreateThreadId,
  async findActiveThreadId(db: SqliteExecutor, threadId: string): Promise<string | null> {
    const exists = await db.get<{ id: string }>(
      `SELECT id FROM threads WHERE id = ? AND deleted_at IS NULL`,
      threadId,
    );
    return exists?.id ?? null;
  },
  async insertMoment(
    db: SqliteExecutor,
    record: {
      id: string;
      content: string;
      happenedAt: number;
      pinned: 0 | 1;
      threadId: string | null;
      clientEventId: string | null;
      now: number;
    },
  ): Promise<void> {
    await db.run(
      `INSERT INTO moments
          (id, content, happened_at, pinned, thread_id, client_event_id, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      record.id,
      record.content,
      record.happenedAt,
      record.pinned,
      record.threadId,
      record.clientEventId,
      record.now,
      record.now,
    );
  },
  async updateMomentRow(
    db: SqliteExecutor,
    record: {
      id: string;
      content: string;
      happenedAt: number;
      pinned: number;
      threadId: string | null;
      now: number;
    },
  ): Promise<void> {
    await db.run(
      `UPDATE moments
          SET content = ?, happened_at = ?, pinned = ?, thread_id = ?, updated_at = ?
        WHERE id = ?`,
      record.content,
      record.happenedAt,
      record.pinned,
      record.threadId,
      record.now,
      record.id,
    );
  },
  async touchThread(db: SqliteExecutor, threadId: string, now: number): Promise<void> {
    await db.run(`UPDATE threads SET updated_at = ? WHERE id = ?`, now, threadId);
  },
  listLinkAttachments(
    db: SqliteExecutor,
    momentId: string,
  ): Promise<Array<{ url: string | null; title: string | null }>> {
    return db.all<{ url: string | null; title: string | null }>(
      `SELECT url, title FROM moment_attachments WHERE moment_id = ? AND kind = 'link'`,
      momentId,
    );
  },
  async deleteAttachments(db: SqliteExecutor, momentId: string): Promise<void> {
    await db.run(`DELETE FROM moment_attachments WHERE moment_id = ?`, momentId);
  },
  insertAttachments: insertMomentAttachments,
  async appendLinkAttachments(
    db: SqliteExecutor,
    momentId: string,
    links: Array<{ id: string; url: string; domain: string | null }>,
    now: number,
  ): Promise<void> {
    const maxSortRow = await db.get<{ m: number | null }>(
      `SELECT MAX(sort_order) AS m FROM moment_attachments WHERE moment_id = ?`,
      momentId,
    );
    let nextSort = Number(maxSortRow?.m ?? -1) + 1;
    for (const link of links) {
      await db.run(
        `INSERT INTO moment_attachments
          (id, moment_id, kind, url, title, domain, sort_order, created_at)
         VALUES (?, ?, 'link', ?, NULL, ?, ?, ?)`,
        link.id,
        momentId,
        link.url,
        link.domain,
        nextSort++,
        now,
      );
    }
  },
  async getAttachmentPreview(
    db: SqliteExecutor,
    attachmentId: string,
  ): Promise<{ moment_id: string; title: string | null; domain: string | null } | null> {
    return (
      (await db.get<{ moment_id: string; title: string | null; domain: string | null }>(
        `SELECT moment_id, title, domain FROM moment_attachments WHERE id = ?`,
        attachmentId,
      )) ?? null
    );
  },
  async updateAttachmentPreview(
    db: SqliteExecutor,
    attachmentId: string,
    preview: { title: string | null; domain: string | null },
  ): Promise<void> {
    await db.run(
      `UPDATE moment_attachments SET title = ?, domain = ? WHERE id = ?`,
      preview.title,
      preview.domain,
      attachmentId,
    );
  },
  async listTagNames(db: SqliteExecutor, momentId: string): Promise<string[]> {
    const rows = await db.all<{ name: string }>(
      `SELECT tg.name FROM moment_tags et
         JOIN tags tg ON tg.id = et.tag_id
        WHERE et.moment_id = ?`,
      momentId,
    );
    return rows.map((row) => row.name);
  },
  replaceTags: replaceMomentTags,
  rebuildFts: rebuildMomentFts,
};
