import { newId } from "@shiguang/shared";
import type {
  CreateMomentRequest,
  Moment,
  MomentAttachmentInput,
  UpdateMomentRequest,
} from "@shiguang/shared/moments";
import { extractDomain } from "../../services/link-preview";
import { getMoment, type AttachmentRow, type MomentRow } from "./moment-reads";
import { rebuildMomentFts } from "./moment-index";
import {
  consumePendingMomentUploads,
  deleteMomentWithLifecycle,
  findTombstonedMomentByClientEventId,
} from "../moment-lifecycle";
import { resolveOrCreateThreadId } from "./threads";
import { replaceMomentTags } from "./tags";
import type { SqliteExecutor } from "../sqlite";

const URL_EXTRACT_PATTERN = /https?:\/\/[^\s<>()]+/gi;
const URL_TRAILING_PUNCT = /[.,;!?，。；！？、)）】》」』”’]+$/;
const INLINE_TAG_PATTERN = /(^|[\s([{"'“‘（【「『])#([\p{L}\p{N}_-]{1,32})/gu;

const extractInlineTags = (content: string): string[] => {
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
  return [...new Set(tags)].slice(0, 20);
};

const extractBareUrls = (content: string): string[] => {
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

const parseTimestampOrNow = (iso: string | undefined, fallback: number): number => {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? fallback : parsed;
};

type AttachmentValues = Omit<AttachmentRow, "id" | "moment_id" | "sort_order" | "created_at">;

const buildAttachmentRows = (
  content: string,
  explicit?: MomentAttachmentInput[],
): AttachmentValues[] => {
  const out: AttachmentValues[] = [];
  const seenKeys = new Set<string>();
  const seenUrls = new Set<string>();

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

const insertMomentAttachments = async (
  db: SqliteExecutor,
  momentId: string,
  items: ReturnType<typeof buildAttachmentRows>,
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

export type CreateMomentResult =
  | {
      moment: Moment;
      linksToEnrich: Array<{ id: string; url: string }>;
      deduplicated: boolean;
      deleted?: false;
    }
  | {
      moment: null;
      linksToEnrich: [];
      deduplicated: true;
      deleted: true;
      deletedId: string;
      purged: boolean;
    };

export const createMoment = async (
  db: SqliteExecutor,
  input: CreateMomentRequest,
  now: number,
): Promise<CreateMomentResult> => {
  // UserHub serializes the lookup and all dependent writes in one SQLite transaction.
  if (input.client_event_id) {
    const existing = await db.get<{ id: string; deleted_at: number | null }>(
      `SELECT id, deleted_at FROM moments WHERE client_event_id = ?`,
      input.client_event_id,
    );
    if (existing) {
      if (existing.deleted_at !== null) {
        return {
          moment: null,
          linksToEnrich: [],
          deduplicated: true,
          deleted: true,
          deletedId: existing.id,
          purged: false,
        };
      }
      const mapped = await getMoment(db, existing.id);
      if (mapped) return { moment: mapped, linksToEnrich: [], deduplicated: true };
    }
    const tombstoned = await findTombstonedMomentByClientEventId(db, input.client_event_id);
    if (tombstoned) {
      return {
        moment: null,
        linksToEnrich: [],
        deduplicated: true,
        deleted: true,
        deletedId: tombstoned.id,
        purged: tombstoned.purged,
      };
    }
  }

  const content = input.content?.trim() ?? "";
  const id = newId("mom");
  const happenedAtMs = parseTimestampOrNow(input.happened_at, now);
  const resolvedThreadId = await resolveOrCreateThreadId(
    db,
    input.thread_id,
    input.thread_title,
    now,
  );
  await db.run(
    `INSERT INTO moments
        (id, content, happened_at, pinned, thread_id, client_event_id, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    id,
    content,
    happenedAtMs,
    input.pinned ? 1 : 0,
    resolvedThreadId,
    input.client_event_id ?? null,
    now,
    now,
  );

  if (resolvedThreadId) {
    await db.run(`UPDATE threads SET updated_at = ? WHERE id = ?`, now, resolvedThreadId);
  }

  const attachmentRows = buildAttachmentRows(content, input.attachments);
  const linksToEnrich = await insertMomentAttachments(db, id, attachmentRows, now);
  await consumePendingMomentUploads(
    db,
    attachmentRows.map((item) => item.r2_key ?? ""),
  );

  const mergedTags = [...(input.tags ?? []), ...extractInlineTags(content)];
  if (mergedTags.length > 0) {
    await replaceMomentTags(db, id, mergedTags, now);
  }

  await rebuildMomentFts(db, id);
  const moment = (await getMoment(db, id))!;
  return { moment, linksToEnrich, deduplicated: false };
};

export const updateMoment = async (
  db: SqliteExecutor,
  id: string,
  input: UpdateMomentRequest,
  now: number,
): Promise<{ moment: Moment; linksToEnrich: Array<{ id: string; url: string }> } | null> => {
  const row = await getMomentRow(db, id);
  if (!row || row.deleted_at !== null) return null;

  const nextContent = input.content?.trim() ?? row.content;
  const nextHappenedAt =
    input.happened_at !== undefined
      ? parseTimestampOrNow(input.happened_at, row.happened_at)
      : row.happened_at;
  const nextPinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : row.pinned;
  let nextThreadId = row.thread_id;
  if (input.thread_id !== undefined) {
    if (input.thread_id === null) {
      nextThreadId = null;
    } else {
      const exists = await db.get<{ id: string }>(
        `SELECT id FROM threads WHERE id = ? AND deleted_at IS NULL`,
        input.thread_id,
      );
      nextThreadId = exists?.id ?? null;
    }
  }

  let linksToEnrich: Array<{ id: string; url: string }> = [];
  await db.run(
    `UPDATE moments
        SET content = ?, happened_at = ?, pinned = ?, thread_id = ?, updated_at = ?
      WHERE id = ?`,
    nextContent,
    nextHappenedAt,
    nextPinned,
    nextThreadId,
    now,
    id,
  );

  if (input.attachments !== undefined) {
    // Preserve already-fetched titles for identical link URLs.
    const existingLinks = await db.all<{ url: string | null; title: string | null }>(
      `SELECT url, title FROM moment_attachments WHERE moment_id = ? AND kind = 'link'`,
      id,
    );
    const titleByUrl = new Map<string, string>();
    for (const el of existingLinks) {
      if (el.url && el.title) titleByUrl.set(el.url, el.title);
    }
    await db.run(`DELETE FROM moment_attachments WHERE moment_id = ?`, id);
    const rowsToInsert = buildAttachmentRows(nextContent, input.attachments).map((item) =>
      item.kind === "link" && item.url && !item.title && titleByUrl.has(item.url)
        ? { ...item, title: titleByUrl.get(item.url)! }
        : item,
    );
    linksToEnrich = await insertMomentAttachments(db, id, rowsToInsert, now);
    await consumePendingMomentUploads(
      db,
      rowsToInsert.map((item) => item.r2_key ?? ""),
    );
  } else if (input.content !== undefined) {
    const existingLinks = await db.all<{ url: string | null }>(
      `SELECT url FROM moment_attachments WHERE moment_id = ? AND kind = 'link'`,
      id,
    );
    const existingUrls = new Set(existingLinks.map((l) => l.url).filter(Boolean));
    const maxSortRow = await db.get<{ m: number | null }>(
      `SELECT MAX(sort_order) AS m FROM moment_attachments WHERE moment_id = ?`,
      id,
    );
    let nextSort = Number(maxSortRow?.m ?? -1) + 1;
    for (const bareUrl of extractBareUrls(nextContent)) {
      if (existingUrls.has(bareUrl)) continue;
      existingUrls.add(bareUrl);
      const attId = newId("att");
      await db.run(
        `INSERT INTO moment_attachments
          (id, moment_id, kind, url, title, domain, sort_order, created_at)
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
    await replaceMomentTags(db, id, input.tags, now);
  } else if (input.content !== undefined) {
    const inlineTags = extractInlineTags(nextContent);
    if (inlineTags.length > 0) {
      const existingTags = await db.all<{ name: string }>(
        `SELECT tg.name FROM moment_tags et
           JOIN tags tg ON tg.id = et.tag_id
          WHERE et.moment_id = ?`,
        id,
      );
      await replaceMomentTags(db, id, [...existingTags.map((t) => t.name), ...inlineTags], now);
    }
  }

  if (nextThreadId) {
    await db.run(`UPDATE threads SET updated_at = ? WHERE id = ?`, now, nextThreadId);
  }
  await rebuildMomentFts(db, id);
  const moment = (await getMoment(db, id))!;
  return { moment, linksToEnrich };
};

export const updateMomentAttachmentPreview = async (
  db: SqliteExecutor,
  attachmentId: string,
  preview: { title: string | null; domain: string | null },
): Promise<{ updated: boolean; momentId: string | null }> => {
  const row = await db.get<{ moment_id: string; title: string | null; domain: string | null }>(
    `SELECT moment_id, title, domain FROM moment_attachments WHERE id = ?`,
    attachmentId,
  );
  if (!row) return { updated: false, momentId: null };
  const nextTitle = row.title || preview.title;
  const nextDomain = row.domain || preview.domain;
  if (nextTitle === row.title && nextDomain === row.domain) {
    return { updated: false, momentId: row.moment_id };
  }
  await db.run(
    `UPDATE moment_attachments SET title = ?, domain = ? WHERE id = ?`,
    nextTitle,
    nextDomain,
    attachmentId,
  );
  await rebuildMomentFts(db, row.moment_id);
  return { updated: true, momentId: row.moment_id };
};

export const deleteMoment = async (db: SqliteExecutor, id: string, now: number): Promise<boolean> =>
  deleteMomentWithLifecycle(db, id, now);
