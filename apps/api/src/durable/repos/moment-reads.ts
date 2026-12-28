import {
  ftsPhrase,
  isFtsQueryUsable,
  toIso,
  type Moment,
  type MomentAttachment,
  type MomentAttachmentKind,
  type MomentListQuery,
} from "@shiguang/shared";
import type { SqliteExecutor, SqliteValue } from "../sqlite";
import { normalizeTagName } from "./tags";

export interface MomentRow {
  id: string;
  content: string;
  happened_at: number;
  pinned: number;
  thread_id: string | null;
  client_event_id: string | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AttachmentRow {
  id: string;
  moment_id: string;
  kind: MomentAttachmentKind;
  r2_key: string | null;
  filename: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  url: string | null;
  title: string | null;
  domain: string | null;
  sort_order: number;
  created_at: number;
}

const escapeLike = (value: string): string => value.replaceAll(/[%_\\]/g, "\\$&");

const mapAttachment = (row: AttachmentRow): MomentAttachment => ({
  id: row.id,
  kind: row.kind,
  r2_key: row.r2_key,
  url: row.kind === "link" ? row.url : row.r2_key ? `/api/media/${row.r2_key}` : null,
  filename: row.filename,
  mime_type: row.mime_type,
  size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
  duration_ms: row.duration_ms === null ? null : Number(row.duration_ms),
  width: row.width === null ? null : Number(row.width),
  height: row.height === null ? null : Number(row.height),
  title: row.title,
  domain: row.domain,
});

const parseCompositeCursor = (cursor?: string) => {
  const match = cursor?.match(/^(-?\d+):(.+)$/);
  return match && Number.isSafeInteger(Number(match[1]))
    ? { at: Number(match[1]), id: match[2]! }
    : null;
};

export const hydrateMoments = async (db: SqliteExecutor, rows: MomentRow[]): Promise<Moment[]> => {
  if (rows.length === 0) return [];
  const momentIds = rows.map((r) => r.id);
  const momentIdsJson = JSON.stringify(momentIds);

  const attachmentRows = await db.all<AttachmentRow>(
    `SELECT * FROM moment_attachments
      WHERE moment_id IN (SELECT value FROM json_each(?))
      ORDER BY sort_order ASC, created_at ASC`,
    momentIdsJson,
  );
  const attachmentsByMoment = new Map<string, MomentAttachment[]>();
  for (const row of attachmentRows) {
    const list = attachmentsByMoment.get(row.moment_id) ?? [];
    list.push(mapAttachment(row));
    attachmentsByMoment.set(row.moment_id, list);
  }

  const tagRows = await db.all<{ moment_id: string; name: string }>(
    `SELECT et.moment_id, tg.name
       FROM moment_tags et
       JOIN tags tg ON tg.id = et.tag_id
      WHERE et.moment_id IN (SELECT value FROM json_each(?))
      ORDER BY tg.name ASC`,
    momentIdsJson,
  );
  const tagsByMoment = new Map<string, string[]>();
  for (const row of tagRows) {
    const list = tagsByMoment.get(row.moment_id) ?? [];
    list.push(row.name);
    tagsByMoment.set(row.moment_id, list);
  }

  const threadIds = [
    ...new Set(rows.map((r) => r.thread_id).filter((id): id is string => Boolean(id))),
  ];
  const threadMeta = new Map<string, { title: string; count: number }>();
  if (threadIds.length > 0) {
    const tRows = await db.all<{ id: string; title: string; moment_count: number }>(
      `SELECT t.id, t.title,
              (SELECT COUNT(*) FROM moments e
                WHERE e.thread_id = t.id AND e.deleted_at IS NULL) AS moment_count
         FROM threads t
        WHERE t.id IN (SELECT value FROM json_each(?)) AND t.deleted_at IS NULL`,
      JSON.stringify(threadIds),
    );
    for (const tr of tRows) {
      threadMeta.set(tr.id, { title: tr.title, count: Number(tr.moment_count ?? 0) });
    }
  }

  return rows.map((row) => {
    const attachments = attachmentsByMoment.get(row.id) ?? [];
    const thread = row.thread_id ? (threadMeta.get(row.thread_id) ?? null) : null;
    const threadCount = thread?.count ?? 0;

    return {
      id: row.id,
      content: row.content,
      thread_id: thread ? row.thread_id : null,
      thread_title: thread?.title ?? null,
      thread_moment_count: threadCount,
      attachments,
      tags: tagsByMoment.get(row.id) ?? [],
      pinned: row.pinned === 1,
      happened_at: toIso(row.happened_at)!,
      client_event_id: row.client_event_id ?? null,
      created_at: toIso(row.created_at)!,
      updated_at: toIso(row.updated_at)!,
    };
  });
};

export const getMoment = async (db: SqliteExecutor, id: string): Promise<Moment | null> => {
  const row = await db.get<MomentRow>(
    `SELECT * FROM moments WHERE id = ? AND deleted_at IS NULL`,
    id,
  );
  if (!row) return null;
  const [mapped] = await hydrateMoments(db, [row]);
  return mapped ?? null;
};

type MomentListInput = MomentListQuery & { ftsVirtual: boolean };

export const listMoments = async (
  db: SqliteExecutor,
  input: MomentListInput,
): Promise<{ items: Moment[]; next_cursor: string | null }> => {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const parsedCursor = parseCompositeCursor(input.cursor);
  const fromMs = input.from ? Date.parse(input.from) : NaN;
  const toMs = input.to ? Date.parse(input.to) : NaN;
  const query = input.q?.trim() ?? "";

  const baseSelect = `SELECT e.* FROM moments e WHERE e.deleted_at IS NULL`;

  const run = async (
    searchClause: string,
    searchParams: Array<string | number>,
  ): Promise<MomentRow[]> => {
    const params: SqliteValue[] = [];
    let where = baseSelect;
    if (parsedCursor) {
      where += ` AND (e.happened_at < ? OR (e.happened_at = ? AND e.id < ?))`;
      params.push(parsedCursor.at, parsedCursor.at, parsedCursor.id);
    }
    if (!Number.isNaN(fromMs)) {
      where += ` AND e.happened_at >= ?`;
      params.push(fromMs);
    }
    if (!Number.isNaN(toMs)) {
      where += ` AND e.happened_at < ?`;
      params.push(toMs);
    }
    if (input.thread_id) {
      where += ` AND e.thread_id = ?`;
      params.push(input.thread_id);
    }
    if (input.pinned !== undefined) {
      where += ` AND e.pinned = ?`;
      params.push(input.pinned ? 1 : 0);
    }
    if (input.tag) {
      where += ` AND EXISTS (
        SELECT 1 FROM moment_tags et
          JOIN tags tg ON tg.id = et.tag_id
         WHERE et.moment_id = e.id AND tg.name = ?
      )`;
      params.push(normalizeTagName(input.tag));
    }
    if (input.kind) {
      where += ` AND EXISTS (
        SELECT 1 FROM moment_attachments a
         WHERE a.moment_id = e.id AND a.kind = ?
      )`;
      params.push(input.kind);
    }
    if (searchClause) {
      where += ` AND ${searchClause}`;
      params.push(...searchParams);
    }
    where += ` ORDER BY e.happened_at DESC, e.id DESC LIMIT ?`;
    params.push(limit + 1);
    return db.all<MomentRow>(where, ...params);
  };

  let rows: MomentRow[] = [];
  if (query) {
    if (input.ftsVirtual && isFtsQueryUsable(query)) {
      try {
        rows = await run(`e.id IN (SELECT moment_id FROM moment_fts WHERE moment_fts MATCH ?)`, [
          ftsPhrase(query),
        ]);
      } catch (error) {
        const { createLogger, redactValue } = await import("../../lib/logger");
        createLogger({ correlationId: `fts_${crypto.randomUUID()}` }).warn("moments.fts_fallback", {
          errorCategory: "storage_sqlite",
          detail: "stream FTS query failed, falling back to LIKE",
          meta: { error: redactValue(error) },
        });
      }
    }
    if (rows.length === 0) {
      const like = `%${escapeLike(query)}%`;
      rows = await run(
        `(e.content LIKE ? ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM threads t
             WHERE t.id = e.thread_id AND t.deleted_at IS NULL AND t.title LIKE ? ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM moment_tags et
              JOIN tags tg ON tg.id = et.tag_id
             WHERE et.moment_id = e.id AND tg.name LIKE ? ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM moment_attachments a
             WHERE a.moment_id = e.id AND (
               a.filename LIKE ? ESCAPE '\\'
               OR a.title LIKE ? ESCAPE '\\'
               OR a.domain LIKE ? ESCAPE '\\'
               OR a.url LIKE ? ESCAPE '\\'
             )
          ))`,
        [like, like, like, like, like, like, like],
      );
    }
  } else {
    rows = await run("", []);
  }

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? `${last.happened_at}:${last.id}` : null;
  return { items: await hydrateMoments(db, page), next_cursor: nextCursor };
};

const formatAttachmentSummary = (att: MomentAttachment): string => {
  if (att.kind === "link") {
    const label = att.title || att.domain || att.url || "链接";
    return `[链接] ${label}${att.url ? ` (${att.url})` : ""}`;
  }
  if (att.kind === "audio") {
    const sec =
      att.duration_ms !== null ? ` ${Math.max(1, Math.round(att.duration_ms / 1000))}s` : "";
    return `[语音${sec}]${att.filename ? ` ${att.filename}` : ""}`;
  }
  if (att.kind === "file") {
    return `[文件] ${att.filename || att.mime_type || "附件"}`;
  }
  return `[图片]${att.filename ? ` ${att.filename}` : ""}`;
};

export interface HandoffMoment {
  id: string;
  happened_at: string;
  content: string;
  tags: string[];
  attachment_summaries: string[];
  thread_title: string | null;
}

// Only explicitly selected threads may expand the set of referenced Moments.
export const resolveMomentHandoff = async (
  db: SqliteExecutor,
  momentIds: string[],
  threadIds: string[],
): Promise<HandoffMoment[] | null> => {
  if (!momentIds.length && !threadIds.length) return [];
  const rows = await db.all<MomentRow>(
    `SELECT e.* FROM moments e
      WHERE e.deleted_at IS NULL AND (
        e.id IN (SELECT value FROM json_each(?))
        OR e.thread_id IN (
          SELECT id FROM threads
          WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))
        )
      )
      ORDER BY e.happened_at ASC, e.id ASC`,
    JSON.stringify(momentIds),
    JSON.stringify(threadIds),
  );
  const moments = await hydrateMoments(db, rows);
  const foundMoments = new Set(moments.map((m) => m.id));
  const foundThreads = new Set(moments.map((m) => m.thread_id));
  // A missing selection must not silently turn into a partial or empty handoff.
  if (
    momentIds.some((id) => !foundMoments.has(id)) ||
    threadIds.some((id) => !foundThreads.has(id))
  ) {
    return null;
  }
  const selectedThreads = new Set(threadIds);
  return moments.map((moment) => ({
    id: moment.id,
    happened_at: moment.happened_at,
    content: moment.content,
    tags: moment.tags,
    attachment_summaries: moment.attachments.map(formatAttachmentSummary),
    thread_title:
      moment.thread_id && selectedThreads.has(moment.thread_id) ? moment.thread_title : null,
  }));
};
