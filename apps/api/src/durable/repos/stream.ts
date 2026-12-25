import type {
  StreamAttachment,
  StreamAttachmentInput,
  StreamAttachmentKind,
  StreamEntry,
  StreamTag,
  StreamThread,
  StreamThreadDetail,
  StreamThreadSummary,
} from "@shiguang/shared";
import { ftsPhrase, isFtsQueryUsable, newId, toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";
import { extractDomain } from "../../services/link-preview";
import type { SqliteExecutor, SqliteValue } from "../sqlite";

interface StreamRow {
  id: string;
  root_id: string | null;
  content: string;
  image_r2_key: string | null;
  happened_at: number;
  pinned: number;
  thread_id: string | null;
  client_event_id: string | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

interface AttachmentRow {
  id: string;
  entry_id: string;
  kind: StreamAttachmentKind;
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

interface ThreadRow {
  id: string;
  title: string;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

interface TagRow {
  id: string;
  name: string;
  color_token: string | null;
  created_at: number;
  count?: number;
}

const imageUrl = (key: string | null): string | null => (key ? `/api/media/${key}` : null);

const escapeLike = (value: string): string => value.replaceAll(/[%_\\]/g, "\\$&");

const firstNonEmptyLine = (text: string, fallback = "线索"): string => {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.length > 40 ? trimmed.slice(0, 40) : trimmed;
    }
  }
  return fallback;
};

const normalizeTagName = (raw: string): string => raw.trim().replace(/^#+/, "").trim().slice(0, 40);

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

const URL_EXTRACT_PATTERN = /https?:\/\/[^\s<>()]+/gi;
const URL_TRAILING_PUNCT = /[.,;!?，。；！？、)）】》」』”’]+$/;
const INLINE_TAG_PATTERN = /(^|[\s([{"'“‘（【「『])#([\p{L}\p{N}_-]{1,32})/gu;

export const extractInlineTags = (content: string): string[] => {
  if (!content) return [];
  // Strip URLs before scanning tags so https://example.com/a#anchor is never treated as a tag.
  const withoutUrls = content.replace(URL_EXTRACT_PATTERN, " ");
  const tags: string[] = [];
  INLINE_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TAG_PATTERN.exec(withoutUrls)) !== null) {
    const tag = match[2];
    if (tag) tags.push(tag);
  }
  return dedupeStrings(tags, 20);
};

export const extractBareUrls = (content: string): string[] => {
  if (!content) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  URL_EXTRACT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_EXTRACT_PATTERN.exec(content)) !== null) {
    const candidate = match[0].replace(URL_TRAILING_PUNCT, "");
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const normalized = parsed.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        urls.push(candidate);
      }
    } catch {
      // ignore malformed URLs
    }
    if (urls.length >= 10) break;
  }
  return urls;
};

export const formatAttachmentSummary = (att: StreamAttachment): string => {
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

const mapAttachment = (row: AttachmentRow): StreamAttachment => ({
  id: row.id,
  kind: row.kind,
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

const parseTimestampOrNow = (iso: string | undefined, fallback: number): number => {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const parseCompositeCursor = (
  cursor: string | undefined,
): { at: number; id: string | null } | null => {
  if (!cursor) return null;
  const trimmed = cursor.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && /^\d+$/.test(trimmed.slice(0, colonIdx))) {
    const at = Number(trimmed.slice(0, colonIdx));
    const id = trimmed.slice(colonIdx + 1) || null;
    if (Number.isFinite(at)) return { at, id };
  }
  const isoMs = Date.parse(trimmed);
  if (!Number.isNaN(isoMs)) return { at: isoMs, id: null };
  return null;
};

const upsertFts = async (db: SqliteExecutor, id: string, content: string): Promise<void> => {
  await db.run(`DELETE FROM stream_fts WHERE entry_id = ?`, id);
  await db.run(`INSERT INTO stream_fts (entry_id, content) VALUES (?, ?)`, id, content);
};

const removeFts = async (db: SqliteExecutor, id: string): Promise<void> => {
  await db.run(`DELETE FROM stream_fts WHERE entry_id = ?`, id);
};

export const rebuildEntryFts = async (db: SqliteExecutor, entryId: string): Promise<void> => {
  const row = await db.get<{
    id: string;
    content: string;
    deleted_at: number | null;
    thread_title: string | null;
  }>(
    `SELECT e.id, e.content, e.deleted_at, t.title AS thread_title
       FROM stream_entries e
       LEFT JOIN stream_threads t ON t.id = e.thread_id AND t.deleted_at IS NULL
      WHERE e.id = ?`,
    entryId,
  );
  if (!row || row.deleted_at !== null) {
    await removeFts(db, entryId);
    return;
  }
  const tags = await db.all<{ name: string }>(
    `SELECT tg.name
       FROM stream_entry_tags et
       JOIN stream_tags tg ON tg.id = et.tag_id
      WHERE et.entry_id = ?`,
    entryId,
  );
  const attachments = await db.all<{
    filename: string | null;
    title: string | null;
    domain: string | null;
    url: string | null;
  }>(`SELECT filename, title, domain, url FROM stream_attachments WHERE entry_id = ?`, entryId);
  const text = [
    row.content,
    row.thread_title ?? "",
    ...tags.map((t) => t.name),
    ...attachments.flatMap((a) => [a.filename ?? "", a.title ?? "", a.domain ?? "", a.url ?? ""]),
  ]
    .filter(Boolean)
    .join(" ");
  await upsertFts(db, entryId, text);
};

const rebuildThreadEntriesFts = async (db: SqliteExecutor, threadId: string): Promise<void> => {
  const entries = await db.all<{ id: string }>(
    `SELECT id FROM stream_entries WHERE thread_id = ? AND deleted_at IS NULL`,
    threadId,
  );
  for (const entry of entries) await rebuildEntryFts(db, entry.id);
};

const hydrateEntries = async (db: SqliteExecutor, rows: StreamRow[]): Promise<StreamEntry[]> => {
  if (rows.length === 0) return [];
  const entryIds = rows.map((r) => r.id);
  const entryIdsJson = JSON.stringify(entryIds);

  const attachmentRows = await db.all<AttachmentRow>(
    `SELECT * FROM stream_attachments
      WHERE entry_id IN (SELECT value FROM json_each(?))
      ORDER BY sort_order ASC, created_at ASC`,
    entryIdsJson,
  );
  const attachmentsByEntry = new Map<string, StreamAttachment[]>();
  for (const row of attachmentRows) {
    const list = attachmentsByEntry.get(row.entry_id) ?? [];
    list.push(mapAttachment(row));
    attachmentsByEntry.set(row.entry_id, list);
  }

  const tagRows = await db.all<{ entry_id: string; name: string }>(
    `SELECT et.entry_id, tg.name
       FROM stream_entry_tags et
       JOIN stream_tags tg ON tg.id = et.tag_id
      WHERE et.entry_id IN (SELECT value FROM json_each(?))
      ORDER BY tg.name ASC`,
    entryIdsJson,
  );
  const tagsByEntry = new Map<string, string[]>();
  for (const row of tagRows) {
    const list = tagsByEntry.get(row.entry_id) ?? [];
    list.push(row.name);
    tagsByEntry.set(row.entry_id, list);
  }

  const threadIds = [
    ...new Set(rows.map((r) => r.thread_id).filter((id): id is string => Boolean(id))),
  ];
  const threadMeta = new Map<string, { title: string; count: number }>();
  if (threadIds.length > 0) {
    const tRows = await db.all<{ id: string; title: string; entry_count: number }>(
      `SELECT t.id, t.title,
              (SELECT COUNT(*) FROM stream_entries e
                WHERE e.thread_id = t.id AND e.deleted_at IS NULL) AS entry_count
         FROM stream_threads t
        WHERE t.id IN (SELECT value FROM json_each(?)) AND t.deleted_at IS NULL`,
      JSON.stringify(threadIds),
    );
    for (const tr of tRows) {
      threadMeta.set(tr.id, { title: tr.title, count: Number(tr.entry_count ?? 0) });
    }
  }

  return rows.map((row) => {
    const attachments = attachmentsByEntry.get(row.id) ?? [];
    const firstImage = attachments.find((a) => a.kind === "image" && a.url)?.url ?? null;
    const thread = row.thread_id ? (threadMeta.get(row.thread_id) ?? null) : null;
    const threadCount = thread?.count ?? 0;
    const happenedAt = row.happened_at || row.created_at;
    return {
      id: row.id,
      root_id: row.root_id,
      content: row.content,
      image_url: imageUrl(row.image_r2_key) ?? firstImage,
      reply_count: threadCount > 1 ? threadCount - 1 : 0,
      thread_id: thread ? row.thread_id : null,
      thread_title: thread?.title ?? null,
      thread_entry_count: threadCount,
      attachments,
      tags: tagsByEntry.get(row.id) ?? [],
      pinned: row.pinned === 1,
      happened_at: toIso(happenedAt)!,
      client_event_id: row.client_event_id ?? null,
      created_at: toIso(row.created_at)!,
      updated_at: toIso(row.updated_at)!,
    };
  });
};

const hydrateSingleEntry = async (db: SqliteExecutor, id: string): Promise<StreamEntry | null> => {
  const row = await db.get<StreamRow>(
    `SELECT * FROM stream_entries WHERE id = ? AND deleted_at IS NULL`,
    id,
  );
  if (!row) return null;
  const [mapped] = await hydrateEntries(db, [row]);
  return mapped ?? null;
};

const ensureTagId = async (
  db: SqliteExecutor,
  rawName: string,
  now: number,
): Promise<string | null> => {
  const name = normalizeTagName(rawName);
  if (!name) return null;
  const existing = await db.get<{ id: string }>(`SELECT id FROM stream_tags WHERE name = ?`, name);
  if (existing) return existing.id;
  const id = newId("tag");
  await db.run(
    `INSERT OR IGNORE INTO stream_tags (id, name, color_token, created_at) VALUES (?, ?, NULL, ?)`,
    id,
    name,
    now,
  );
  const resolved = await db.get<{ id: string }>(`SELECT id FROM stream_tags WHERE name = ?`, name);
  return resolved?.id ?? id;
};

const replaceEntryTags = async (
  db: SqliteExecutor,
  entryId: string,
  tagNames: string[],
  now: number,
): Promise<void> => {
  await db.run(`DELETE FROM stream_entry_tags WHERE entry_id = ?`, entryId);
  const deduped = dedupeStrings(tagNames.map(normalizeTagName), 20);
  for (const name of deduped) {
    const tagId = await ensureTagId(db, name, now);
    if (tagId) {
      await db.run(
        `INSERT OR IGNORE INTO stream_entry_tags (entry_id, tag_id) VALUES (?, ?)`,
        entryId,
        tagId,
      );
    }
  }
};

const buildAttachmentRowsForCreate = (
  content: string,
  legacyImageR2Key: string | undefined,
  explicit: StreamAttachmentInput[] | undefined,
): Array<{
  kind: StreamAttachmentKind;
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
}> => {
  const out: Array<{
    kind: StreamAttachmentKind;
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
  }> = [];
  const seenKeys = new Set<string>();
  const seenUrls = new Set<string>();

  if (legacyImageR2Key) {
    seenKeys.add(legacyImageR2Key);
    out.push({
      kind: "image",
      r2_key: legacyImageR2Key,
      filename: null,
      mime_type: null,
      size_bytes: null,
      duration_ms: null,
      width: null,
      height: null,
      url: null,
      title: null,
      domain: null,
    });
  }

  for (const item of explicit ?? []) {
    if (item.kind === "link") {
      let normalized = item.url;
      try {
        normalized = new URL(item.url).toString();
      } catch {
        // keep raw
      }
      if (seenUrls.has(normalized)) continue;
      seenUrls.add(normalized);
      out.push({
        kind: "link",
        r2_key: null,
        filename: null,
        mime_type: null,
        size_bytes: null,
        duration_ms: null,
        width: null,
        height: null,
        url: item.url,
        title: item.title?.trim() || null,
        domain: extractDomain(item.url),
      });
    } else {
      if (seenKeys.has(item.r2_key)) continue;
      seenKeys.add(item.r2_key);
      out.push({
        kind: item.kind,
        r2_key: item.r2_key,
        filename: item.filename ?? null,
        mime_type: item.mime_type ?? null,
        size_bytes: item.size_bytes ?? null,
        duration_ms: item.duration_ms ?? null,
        width: item.width ?? null,
        height: item.height ?? null,
        url: null,
        title: null,
        domain: null,
      });
    }
  }

  for (const bareUrl of extractBareUrls(content)) {
    let normalized: string;
    try {
      normalized = new URL(bareUrl).toString();
    } catch {
      continue;
    }
    if (seenUrls.has(normalized)) continue;
    seenUrls.add(normalized);
    out.push({
      kind: "link",
      r2_key: null,
      filename: null,
      mime_type: null,
      size_bytes: null,
      duration_ms: null,
      width: null,
      height: null,
      url: bareUrl,
      title: null,
      domain: extractDomain(bareUrl),
    });
  }

  return out;
};

const insertEntryAttachments = async (
  db: SqliteExecutor,
  entryId: string,
  items: ReturnType<typeof buildAttachmentRowsForCreate>,
  now: number,
): Promise<Array<{ id: string; url: string }>> => {
  const linksToEnrich: Array<{ id: string; url: string }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const id = newId("att");
    await db.run(
      `INSERT INTO stream_attachments
        (id, entry_id, kind, r2_key, filename, mime_type, size_bytes, duration_ms,
         width, height, url, title, domain, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      entryId,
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

export interface StreamListInput {
  q?: string;
  tag?: string;
  thread_id?: string;
  pinned?: boolean;
  kind?: StreamAttachmentKind;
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
  const parsedCursor = parseCompositeCursor(input.cursor);
  const fromMs = input.from ? Date.parse(input.from) : NaN;
  const toMs = input.to ? Date.parse(input.to) : NaN;
  const query = input.q?.trim() ?? "";

  const baseSelect = `SELECT e.* FROM stream_entries e WHERE e.root_id IS NULL AND e.deleted_at IS NULL`;

  const run = async (
    searchClause: string,
    searchParams: Array<string | number>,
  ): Promise<StreamRow[]> => {
    const params: SqliteValue[] = [];
    let where = baseSelect;
    if (parsedCursor) {
      if (parsedCursor.id) {
        where += ` AND (e.happened_at < ? OR (e.happened_at = ? AND e.id < ?))`;
        params.push(parsedCursor.at, parsedCursor.at, parsedCursor.id);
      } else {
        where += ` AND e.happened_at < ?`;
        params.push(parsedCursor.at);
      }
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
        SELECT 1 FROM stream_entry_tags et
          JOIN stream_tags tg ON tg.id = et.tag_id
         WHERE et.entry_id = e.id AND tg.name = ?
      )`;
      params.push(normalizeTagName(input.tag));
    }
    if (input.kind) {
      where += ` AND EXISTS (
        SELECT 1 FROM stream_attachments a
         WHERE a.entry_id = e.id AND a.kind = ?
      )`;
      params.push(input.kind);
    }
    if (searchClause) {
      where += ` AND ${searchClause}`;
      params.push(...searchParams);
    }
    where += ` ORDER BY e.happened_at DESC, e.id DESC LIMIT ?`;
    params.push(limit + 1);
    return db.all<StreamRow>(where, ...params);
  };

  let rows: StreamRow[] = [];
  if (query) {
    if (input.ftsVirtual && isFtsQueryUsable(query)) {
      try {
        rows = await run(`e.id IN (SELECT entry_id FROM stream_fts WHERE stream_fts MATCH ?)`, [
          ftsPhrase(query),
        ]);
      } catch (error) {
        console.warn("[shiguang] stream FTS query failed, falling back to LIKE", error);
      }
    }
    if (rows.length === 0) {
      const like = `%${escapeLike(query)}%`;
      rows = await run(
        `(e.content LIKE ? ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM stream_threads t
             WHERE t.id = e.thread_id AND t.deleted_at IS NULL AND t.title LIKE ? ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM stream_entry_tags et
              JOIN stream_tags tg ON tg.id = et.tag_id
             WHERE et.entry_id = e.id AND tg.name LIKE ? ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM stream_attachments a
             WHERE a.entry_id = e.id AND (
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
  return { items: await hydrateEntries(db, page), next_cursor: nextCursor };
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
    `SELECT * FROM stream_entries WHERE id = ? AND root_id IS NULL AND deleted_at IS NULL`,
    id,
  )) ?? null;

const resolveOrCreateThreadId = async (
  db: SqliteExecutor,
  threadId: string | undefined,
  threadTitle: string | undefined,
  now: number,
): Promise<string | null> => {
  if (threadId) {
    const existing = await db.get<{ id: string }>(
      `SELECT id FROM stream_threads WHERE id = ? AND deleted_at IS NULL`,
      threadId,
    );
    return existing?.id ?? null;
  }
  const cleanTitle = threadTitle?.trim();
  if (!cleanTitle) return null;
  const existingByTitle = await db.get<{ id: string }>(
    `SELECT id FROM stream_threads WHERE title = ? AND deleted_at IS NULL LIMIT 1`,
    cleanTitle,
  );
  if (existingByTitle) {
    await db.run(`UPDATE stream_threads SET updated_at = ? WHERE id = ?`, now, existingByTitle.id);
    return existingByTitle.id;
  }
  const createdId = newId("thr");
  await db.run(
    `INSERT INTO stream_threads (id, title, deleted_at, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?)`,
    createdId,
    cleanTitle,
    now,
    now,
  );
  return createdId;
};

export interface CreateStreamEntryRepoInput {
  content: string;
  imageR2Key?: string;
  attachments?: StreamAttachmentInput[];
  tags?: string[];
  happenedAt?: string;
  pinned?: boolean;
  threadId?: string;
  threadTitle?: string;
  clientEventId?: string;
}

export const createStreamEntry = async (
  db: SqliteExecutor,
  input: CreateStreamEntryRepoInput,
  now: number,
): Promise<{
  entry: StreamEntry;
  linksToEnrich: Array<{ id: string; url: string }>;
  deduplicated: boolean;
}> => {
  if (input.clientEventId) {
    const existing = await db.get<{ id: string }>(
      `SELECT id FROM stream_entries WHERE client_event_id = ? AND deleted_at IS NULL`,
      input.clientEventId,
    );
    if (existing) {
      const mapped = await hydrateSingleEntry(db, existing.id);
      if (mapped) return { entry: mapped, linksToEnrich: [], deduplicated: true };
    }
  }

  const id = newId("str");
  const happenedAtMs = parseTimestampOrNow(input.happenedAt, now);
  const resolvedThreadId = await resolveOrCreateThreadId(
    db,
    input.threadId,
    input.threadTitle,
    now,
  );
  const firstImgAtt = input.attachments?.find(
    (a): a is Extract<StreamAttachmentInput, { r2_key: string }> =>
      a.kind === "image" && "r2_key" in a,
  );
  const primaryImageKey = input.imageR2Key ?? firstImgAtt?.r2_key ?? null;

  try {
    await db.run(
      `INSERT INTO stream_entries
        (id, root_id, content, image_r2_key, happened_at, pinned, thread_id, client_event_id, deleted_at, created_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      id,
      input.content,
      primaryImageKey,
      happenedAtMs,
      input.pinned ? 1 : 0,
      resolvedThreadId,
      input.clientEventId ?? null,
      now,
      now,
    );
  } catch (error) {
    if (input.clientEventId) {
      const existing = await db.get<{ id: string }>(
        `SELECT id FROM stream_entries WHERE client_event_id = ? AND deleted_at IS NULL`,
        input.clientEventId,
      );
      if (existing) {
        const mapped = await hydrateSingleEntry(db, existing.id);
        if (mapped) return { entry: mapped, linksToEnrich: [], deduplicated: true };
      }
    }
    throw error;
  }

  if (resolvedThreadId) {
    await db.run(`UPDATE stream_threads SET updated_at = ? WHERE id = ?`, now, resolvedThreadId);
  }

  const attachmentRows = buildAttachmentRowsForCreate(
    input.content,
    input.imageR2Key,
    input.attachments,
  );
  const linksToEnrich = await insertEntryAttachments(db, id, attachmentRows, now);

  const mergedTags = dedupeStrings([
    ...(input.tags ?? []).map(normalizeTagName),
    ...extractInlineTags(input.content),
  ]);
  if (mergedTags.length > 0) {
    await replaceEntryTags(db, id, mergedTags, now);
  }

  await rebuildEntryFts(db, id);
  const entry = (await hydrateSingleEntry(db, id))!;
  return { entry, linksToEnrich, deduplicated: false };
};

export interface UpdateStreamEntryRepoInput {
  content?: string;
  happenedAt?: string;
  pinned?: boolean;
  threadId?: string | null;
  tags?: string[];
  attachments?: StreamAttachmentInput[];
}

export const updateStreamEntry = async (
  db: SqliteExecutor,
  id: string,
  input: UpdateStreamEntryRepoInput,
  now: number,
): Promise<{ entry: StreamEntry; linksToEnrich: Array<{ id: string; url: string }> } | null> => {
  const row = await getStreamEntryRow(db, id);
  if (!row || row.deleted_at !== null) return null;

  const nextContent = input.content !== undefined ? input.content : row.content;
  const nextHappenedAt =
    input.happenedAt !== undefined
      ? parseTimestampOrNow(input.happenedAt, row.happened_at)
      : row.happened_at;
  const nextPinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : row.pinned;
  let nextThreadId = row.thread_id;
  if (input.threadId !== undefined) {
    if (input.threadId === null) {
      nextThreadId = null;
    } else {
      const exists = await db.get<{ id: string }>(
        `SELECT id FROM stream_threads WHERE id = ? AND deleted_at IS NULL`,
        input.threadId,
      );
      nextThreadId = exists?.id ?? null;
    }
  }

  let nextImageKey = row.image_r2_key;
  let linksToEnrich: Array<{ id: string; url: string }> = [];

  if (input.attachments !== undefined) {
    const firstImg = input.attachments.find((a) => a.kind === "image" && "r2_key" in a);
    nextImageKey = firstImg && "r2_key" in firstImg ? firstImg.r2_key : null;
  }

  await db.run(
    `UPDATE stream_entries
        SET content = ?, image_r2_key = ?, happened_at = ?, pinned = ?, thread_id = ?, updated_at = ?
      WHERE id = ?`,
    nextContent,
    nextImageKey,
    nextHappenedAt,
    nextPinned,
    nextThreadId,
    now,
    id,
  );

  if (input.attachments !== undefined) {
    // Preserve already-fetched titles for identical link URLs.
    const existingLinks = await db.all<{ url: string | null; title: string | null }>(
      `SELECT url, title FROM stream_attachments WHERE entry_id = ? AND kind = 'link'`,
      id,
    );
    const titleByUrl = new Map<string, string>();
    for (const el of existingLinks) {
      if (el.url && el.title) titleByUrl.set(el.url, el.title);
    }
    await db.run(`DELETE FROM stream_attachments WHERE entry_id = ?`, id);
    const rowsToInsert = buildAttachmentRowsForCreate(
      nextContent,
      undefined,
      input.attachments,
    ).map((item) =>
      item.kind === "link" && item.url && !item.title && titleByUrl.has(item.url)
        ? { ...item, title: titleByUrl.get(item.url)! }
        : item,
    );
    linksToEnrich = await insertEntryAttachments(db, id, rowsToInsert, now);
  } else if (input.content !== undefined) {
    const existingLinks = await db.all<{ url: string | null }>(
      `SELECT url FROM stream_attachments WHERE entry_id = ? AND kind = 'link'`,
      id,
    );
    const existingUrls = new Set(existingLinks.map((l) => l.url).filter(Boolean));
    const maxSortRow = await db.get<{ m: number | null }>(
      `SELECT MAX(sort_order) AS m FROM stream_attachments WHERE entry_id = ?`,
      id,
    );
    let nextSort = Number(maxSortRow?.m ?? -1) + 1;
    for (const bareUrl of extractBareUrls(nextContent)) {
      if (existingUrls.has(bareUrl)) continue;
      existingUrls.add(bareUrl);
      const attId = newId("att");
      await db.run(
        `INSERT INTO stream_attachments
          (id, entry_id, kind, url, title, domain, sort_order, created_at)
         VALUES (?, ?, 'link', ?, NULL, ?, ?, ?)`,
        attId,
        id,
        bareUrl,
        extractDomain(bareUrl),
        nextSort++,
        now,
      );
      linksToEnrich.push({ id: attId, url: bareUrl });
    }
  }

  if (input.tags !== undefined) {
    await replaceEntryTags(db, id, input.tags, now);
  } else if (input.content !== undefined) {
    const inlineTags = extractInlineTags(nextContent);
    if (inlineTags.length > 0) {
      const existingTags = await db.all<{ name: string }>(
        `SELECT tg.name FROM stream_entry_tags et
           JOIN stream_tags tg ON tg.id = et.tag_id
          WHERE et.entry_id = ?`,
        id,
      );
      await replaceEntryTags(db, id, [...existingTags.map((t) => t.name), ...inlineTags], now);
    }
  }

  if (nextThreadId) {
    await db.run(`UPDATE stream_threads SET updated_at = ? WHERE id = ?`, now, nextThreadId);
  }
  await rebuildEntryFts(db, id);
  const entry = (await hydrateSingleEntry(db, id))!;
  return { entry, linksToEnrich };
};

export const updateStreamAttachmentPreview = async (
  db: SqliteExecutor,
  attachmentId: string,
  preview: { title: string | null; domain: string | null },
): Promise<{ updated: boolean; entryId: string | null }> => {
  const row = await db.get<{ entry_id: string; title: string | null; domain: string | null }>(
    `SELECT entry_id, title, domain FROM stream_attachments WHERE id = ?`,
    attachmentId,
  );
  if (!row) return { updated: false, entryId: null };
  const nextTitle = row.title || preview.title;
  const nextDomain = row.domain || preview.domain;
  if (nextTitle === row.title && nextDomain === row.domain) {
    return { updated: false, entryId: row.entry_id };
  }
  await db.run(
    `UPDATE stream_attachments SET title = ?, domain = ? WHERE id = ?`,
    nextTitle,
    nextDomain,
    attachmentId,
  );
  await rebuildEntryFts(db, row.entry_id);
  return { updated: true, entryId: row.entry_id };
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

/* ------------------------------------------------------------------ */
/* Threads CRUD                                                        */
/* ------------------------------------------------------------------ */

interface ThreadSummaryRow extends ThreadRow {
  entry_count: number;
  latest_happened_at: number | null;
  latest_content: string | null;
}

// Count via the thread index; fetch only the winning entry's body, even for long threads.
const threadSummarySql = `
  SELECT t.*, COUNT(e.happened_at) AS entry_count, MAX(e.happened_at) AS latest_happened_at,
         (SELECT content FROM stream_entries
           WHERE thread_id = t.id AND deleted_at IS NULL
           ORDER BY happened_at DESC, id DESC LIMIT 1) AS latest_content
    FROM stream_threads t
    LEFT JOIN stream_entries e ON e.thread_id = t.id AND e.deleted_at IS NULL
   WHERE t.deleted_at IS NULL`;

const mapThreadSummary = (row: ThreadSummaryRow): StreamThreadSummary => ({
  id: row.id,
  title: row.title,
  entry_count: Number(row.entry_count),
  latest_happened_at: row.latest_happened_at ? toIso(row.latest_happened_at) : null,
  latest_preview: truncate((row.latest_content ?? "").replace(/\s+/g, " ").trim(), 100),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const getThreadSummary = async (
  db: SqliteExecutor,
  id: string,
): Promise<StreamThreadSummary | null> => {
  const row = await db.get<ThreadSummaryRow>(
    `${threadSummarySql} AND t.id = ? GROUP BY t.rowid`,
    id,
  );
  return row ? mapThreadSummary(row) : null;
};

export const listStreamThreads = async (db: SqliteExecutor): Promise<StreamThreadSummary[]> => {
  const rows = await db.all<ThreadSummaryRow>(
    `${threadSummarySql} GROUP BY t.rowid ORDER BY t.updated_at DESC, t.created_at DESC`,
  );
  const summaries = rows.map(mapThreadSummary);
  summaries.sort((a, b) => {
    const aMs = a.latest_happened_at ? Date.parse(a.latest_happened_at) : Date.parse(a.updated_at);
    const bMs = b.latest_happened_at ? Date.parse(b.latest_happened_at) : Date.parse(b.updated_at);
    return bMs - aMs;
  });
  return summaries;
};

export const createStreamThread = async (
  db: SqliteExecutor,
  title: string,
  now: number,
): Promise<StreamThreadSummary> => {
  const id = newId("thr");
  await db.run(
    `INSERT INTO stream_threads (id, title, deleted_at, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?)`,
    id,
    title.trim(),
    now,
    now,
  );
  return (await getThreadSummary(db, id))!;
};

export const getStreamThreadDetail = async (
  db: SqliteExecutor,
  threadId: string,
): Promise<StreamThreadDetail | null> => {
  const thread = await getThreadSummary(db, threadId);
  if (!thread) return null;
  const entryRows = await db.all<StreamRow>(
    `SELECT * FROM stream_entries
      WHERE thread_id = ? AND deleted_at IS NULL
      ORDER BY happened_at ASC, id ASC`,
    threadId,
  );
  return {
    thread,
    items: await hydrateEntries(db, entryRows),
  };
};

export const renameStreamThread = async (
  db: SqliteExecutor,
  threadId: string,
  title: string,
  now: number,
): Promise<StreamThreadSummary | null> => {
  const row = await db.get<ThreadRow>(
    `SELECT * FROM stream_threads WHERE id = ? AND deleted_at IS NULL`,
    threadId,
  );
  if (!row) return null;
  await db.run(
    `UPDATE stream_threads SET title = ?, updated_at = ? WHERE id = ?`,
    title.trim(),
    now,
    threadId,
  );
  await rebuildThreadEntriesFts(db, threadId);
  return getThreadSummary(db, threadId);
};

export const deleteStreamThread = async (
  db: SqliteExecutor,
  threadId: string,
  now: number,
): Promise<boolean> => {
  const row = await db.get<ThreadRow>(
    `SELECT * FROM stream_threads WHERE id = ? AND deleted_at IS NULL`,
    threadId,
  );
  if (!row) return false;
  const linkedEntries = await db.all<{ id: string }>(
    `SELECT id FROM stream_entries WHERE thread_id = ? AND deleted_at IS NULL`,
    threadId,
  );
  // Unlink moments WITHOUT deleting them!
  await db.run(
    `UPDATE stream_entries SET thread_id = NULL, updated_at = ? WHERE thread_id = ?`,
    now,
    threadId,
  );
  await db.run(
    `UPDATE stream_threads SET deleted_at = ?, updated_at = ? WHERE id = ?`,
    now,
    now,
    threadId,
  );
  for (const entry of linkedEntries) await rebuildEntryFts(db, entry.id);
  return true;
};

/* ------------------------------------------------------------------ */
/* Tags CRUD                                                           */
/* ------------------------------------------------------------------ */

const mapTag = (row: TagRow): StreamTag => ({
  id: row.id,
  name: row.name,
  color_token: row.color_token,
  ...(row.count !== undefined ? { count: Number(row.count) } : {}),
  created_at: toIso(row.created_at)!,
});

export const listStreamTags = async (db: SqliteExecutor): Promise<StreamTag[]> => {
  const rows = await db.all<TagRow>(
    `SELECT tg.*,
            (SELECT COUNT(*)
               FROM stream_entry_tags et
               JOIN stream_entries e ON e.id = et.entry_id
              WHERE et.tag_id = tg.id AND e.deleted_at IS NULL AND e.root_id IS NULL) AS count
       FROM stream_tags tg
      ORDER BY count DESC, tg.name ASC`,
  );
  return rows.map(mapTag);
};

export const createStreamTag = async (
  db: SqliteExecutor,
  input: { name: string; color_token?: string | null },
  now: number,
): Promise<StreamTag> => {
  const name = normalizeTagName(input.name);
  const existing = await db.get<TagRow>(`SELECT * FROM stream_tags WHERE name = ?`, name);
  if (existing) {
    if (input.color_token !== undefined && input.color_token !== existing.color_token) {
      await db.run(
        `UPDATE stream_tags SET color_token = ? WHERE id = ?`,
        input.color_token,
        existing.id,
      );
      existing.color_token = input.color_token;
    }
    const countRow = await db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM stream_entry_tags et
         JOIN stream_entries e ON e.id = et.entry_id
        WHERE et.tag_id = ? AND e.deleted_at IS NULL AND e.root_id IS NULL`,
      existing.id,
    );
    return mapTag({ ...existing, count: Number(countRow?.count ?? 0) });
  }
  const id = newId("tag");
  await db.run(
    `INSERT INTO stream_tags (id, name, color_token, created_at) VALUES (?, ?, ?, ?)`,
    id,
    name,
    input.color_token ?? null,
    now,
  );
  const row = (await db.get<TagRow>(`SELECT * FROM stream_tags WHERE id = ?`, id))!;
  return mapTag({ ...row, count: 0 });
};

export const updateStreamTag = async (
  db: SqliteExecutor,
  tagId: string,
  input: { name?: string; color_token?: string | null },
): Promise<StreamTag | null> => {
  const existing = await db.get<TagRow>(`SELECT * FROM stream_tags WHERE id = ?`, tagId);
  if (!existing) return null;
  const nextName = input.name !== undefined ? normalizeTagName(input.name) : existing.name;
  const nextColor = input.color_token !== undefined ? input.color_token : existing.color_token;
  await db.run(
    `UPDATE stream_tags SET name = ?, color_token = ? WHERE id = ?`,
    nextName,
    nextColor,
    tagId,
  );
  if (nextName !== existing.name) {
    const linked = await db.all<{ entry_id: string }>(
      `SELECT entry_id FROM stream_entry_tags WHERE tag_id = ?`,
      tagId,
    );
    for (const item of linked) await rebuildEntryFts(db, item.entry_id);
  }
  const countRow = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM stream_entry_tags et
       JOIN stream_entries e ON e.id = et.entry_id
      WHERE et.tag_id = ? AND e.deleted_at IS NULL AND e.root_id IS NULL`,
    tagId,
  );
  const updated = (await db.get<TagRow>(`SELECT * FROM stream_tags WHERE id = ?`, tagId))!;
  return mapTag({ ...updated, count: Number(countRow?.count ?? 0) });
};

export const deleteStreamTag = async (db: SqliteExecutor, tagId: string): Promise<boolean> => {
  const existing = await db.get<TagRow>(`SELECT * FROM stream_tags WHERE id = ?`, tagId);
  if (!existing) return false;
  const linked = await db.all<{ entry_id: string }>(
    `SELECT entry_id FROM stream_entry_tags WHERE tag_id = ?`,
    tagId,
  );
  await db.run(`DELETE FROM stream_entry_tags WHERE tag_id = ?`, tagId);
  await db.run(`DELETE FROM stream_tags WHERE id = ?`, tagId);
  for (const item of linked) await rebuildEntryFts(db, item.entry_id);
  return true;
};

/* ------------------------------------------------------------------ */
/* Legacy thread/reply API compatibility mapped onto Threads           */
/* ------------------------------------------------------------------ */

export const createStreamReply = async (
  db: SqliteExecutor,
  rootId: string,
  input: CreateStreamEntryRepoInput,
  now: number,
): Promise<{ entry: StreamEntry; linksToEnrich: Array<{ id: string; url: string }> } | null> => {
  const root = await getRootStreamEntry(db, rootId);
  if (!root) return null;

  let threadId = root.thread_id;
  if (!threadId) {
    threadId = `thr_mig_${root.id}`;
    const title = firstNonEmptyLine(root.content, "线索");
    await db.run(
      `INSERT OR IGNORE INTO stream_threads (id, title, deleted_at, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?)`,
      threadId,
      title,
      root.created_at,
      now,
    );
    await db.run(`UPDATE stream_entries SET thread_id = ? WHERE id = ?`, threadId, root.id);
    await rebuildEntryFts(db, root.id);
  }

  const created = await createStreamEntry(db, { ...input, threadId }, now);
  return { entry: created.entry, linksToEnrich: created.linksToEnrich };
};

export const getStreamThread = async (
  db: SqliteExecutor,
  rootId: string,
): Promise<StreamThread | null> => {
  const root = await getRootStreamEntry(db, rootId);
  if (!root) return null;
  const [mappedRoot] = await hydrateEntries(db, [root]);
  if (!mappedRoot) return null;

  if (root.thread_id) {
    const others = await db.all<StreamRow>(
      `SELECT * FROM stream_entries
        WHERE thread_id = ? AND id <> ? AND deleted_at IS NULL
        ORDER BY happened_at ASC, id ASC`,
      root.thread_id,
      rootId,
    );
    return { root: mappedRoot, replies: await hydrateEntries(db, others) };
  }

  const legacyReplies = await db.all<StreamRow>(
    `SELECT * FROM stream_entries
      WHERE root_id = ? AND deleted_at IS NULL
      ORDER BY created_at ASC`,
    rootId,
  );
  return { root: mappedRoot, replies: await hydrateEntries(db, legacyReplies) };
};

/* ------------------------------------------------------------------ */
/* Read-only Bot Handoff Bundle                                        */
/* ------------------------------------------------------------------ */

export interface NeighborSlice {
  id: string;
  root_id: string | null;
  content: string;
  happened_at: string;
  created_at: string;
  tags: string[];
  attachment_summaries: string[];
}

export interface StreamHandoffBundleItem {
  thread_title: string | null;
  root: StreamEntry;
  replies: StreamEntry[];
  neighbors: NeighborSlice[];
}

export const getStreamHandoffBundle = async (
  db: SqliteExecutor,
  entryIds: string[],
  threadIds: string[] = [],
): Promise<StreamHandoffBundleItem[]> => {
  const bundles: StreamHandoffBundleItem[] = [];
  const coveredThreads = new Set<string>();
  const coveredEntries = new Set<string>();

  const pushNeighbors = async (
    startMs: number,
    endMs: number,
    excluded: Set<string>,
  ): Promise<NeighborSlice[]> => {
    const rows = (
      await db.all<StreamRow>(
        `SELECT * FROM stream_entries
          WHERE deleted_at IS NULL AND happened_at BETWEEN ? AND ?
          ORDER BY happened_at ASC LIMIT 80`,
        startMs,
        endMs,
      )
    )
      .filter((row) => !excluded.has(row.id))
      .slice(0, 24);
    const hydrated = await hydrateEntries(db, rows);
    return hydrated.map((item) => ({
      id: item.id,
      root_id: item.root_id,
      content: truncate(item.content, 240),
      happened_at: item.happened_at,
      created_at: item.created_at,
      tags: item.tags,
      attachment_summaries: item.attachments.map(formatAttachmentSummary),
    }));
  };

  for (const threadId of threadIds) {
    if (coveredThreads.has(threadId)) continue;
    const detail = await getStreamThreadDetail(db, threadId);
    if (!detail || detail.items.length === 0) continue;
    coveredThreads.add(threadId);
    const first = detail.items[0]!;
    const rest = detail.items.slice(1);
    const last = detail.items.at(-1)!;
    const excluded = new Set(detail.items.map((item) => item.id));
    for (const id of excluded) coveredEntries.add(id);
    bundles.push({
      thread_title: detail.thread.title,
      root: first,
      replies: rest,
      neighbors: await pushNeighbors(
        Date.parse(first.happened_at) - 2 * 60 * 60 * 1000,
        Date.parse(last.happened_at) + 2 * 60 * 60 * 1000,
        excluded,
      ),
    });
  }

  for (const entryId of entryIds) {
    if (coveredEntries.has(entryId)) continue;
    const thread = await getStreamThread(db, entryId);
    if (!thread) continue;
    if (thread.root.thread_id) coveredThreads.add(thread.root.thread_id);
    const excluded = new Set([thread.root.id, ...thread.replies.map((reply) => reply.id)]);
    for (const id of excluded) coveredEntries.add(id);
    const allTimes = [thread.root, ...thread.replies].map((e) => Date.parse(e.happened_at));
    const start = Math.min(...allTimes) - 2 * 60 * 60 * 1000;
    const end = Math.max(...allTimes) + 2 * 60 * 60 * 1000;
    bundles.push({
      thread_title: thread.root.thread_title,
      root: thread.root,
      replies: thread.replies,
      neighbors: await pushNeighbors(start, end, excluded),
    });
  }

  return bundles;
};
