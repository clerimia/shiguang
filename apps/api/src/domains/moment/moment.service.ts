import { newId } from "@shiguang/shared";
import type {
  CreateMomentRequest,
  Moment,
  MomentAttachmentInput,
  UpdateMomentRequest,
} from "@shiguang/shared/moments";
import type { SqliteExecutor } from "../../durable/sqlite";
import { badRequest } from "../../lib/errors";
import type { RestoreMomentResult } from "./moment-lifecycle.repo";

const URL_EXTRACT_PATTERN = /https?:\/\/[^\s<>()]+/gi;
const URL_TRAILING_PUNCT = /[.,;!?，。；！？、)）】》」』”’]+$/;
const INLINE_TAG_PATTERN = /(^|[\s([{"'“‘（【「『])#([\p{L}\p{N}_-]{1,32})/gu;

const extractInlineTags = (content: string): string[] => {
  if (!content) return [];
  // 先剥离 URL，避免 https://example.com/a#anchor 被误判为行内标签。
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
      // 忽略无法解析的 URL。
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

export interface MomentAttachmentDraft {
  kind: MomentAttachmentInput["kind"];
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
}

const buildAttachmentRows = (
  content: string,
  explicit: MomentAttachmentInput[] | undefined,
  extractDomain: (url: string) => string | null,
): MomentAttachmentDraft[] => {
  const out: MomentAttachmentDraft[] = [];
  const seenKeys = new Set<string>();
  const seenUrls = new Set<string>();

  for (const item of explicit ?? []) {
    if (item.kind === "link") {
      let normalized = item.url;
      try {
        normalized = new URL(item.url).toString();
      } catch {
        // 保留原始链接字符串参与去重。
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

export interface MomentCreateRecord {
  id: string;
  content: string;
  happenedAt: number;
  pinned: 0 | 1;
  threadId: string | null;
  clientEventId: string | null;
  now: number;
}

export interface MomentMutableRow {
  id: string;
  content: string;
  happened_at: number;
  pinned: number;
  thread_id: string | null;
  deleted_at: number | null;
}

export interface MomentUpdateRecord {
  id: string;
  content: string;
  happenedAt: number;
  pinned: number;
  threadId: string | null;
  now: number;
}

export interface MomentLinkPreviewResult {
  updated: boolean;
  momentId: string | null;
}

export interface MomentRepo {
  findByClientEventId(
    tx: SqliteExecutor,
    clientEventId: string,
  ): Promise<{ id: string; deleted_at: number | null } | null>;
  getMomentRow(tx: SqliteExecutor, id: string): Promise<MomentMutableRow | null>;
  getMoment(tx: SqliteExecutor, id: string): Promise<Moment | null>;
  resolveOrCreateThreadId(
    tx: SqliteExecutor,
    threadId: string | undefined,
    threadTitle: string | undefined,
    now: number,
  ): Promise<string | null>;
  findActiveThreadId(tx: SqliteExecutor, threadId: string): Promise<string | null>;
  insertMoment(tx: SqliteExecutor, record: MomentCreateRecord): Promise<void>;
  updateMomentRow(tx: SqliteExecutor, record: MomentUpdateRecord): Promise<void>;
  touchThread(tx: SqliteExecutor, threadId: string, now: number): Promise<void>;
  listLinkAttachments(
    tx: SqliteExecutor,
    momentId: string,
  ): Promise<Array<{ url: string | null; title: string | null }>>;
  deleteAttachments(tx: SqliteExecutor, momentId: string): Promise<void>;
  insertAttachments(
    tx: SqliteExecutor,
    momentId: string,
    rows: MomentAttachmentDraft[],
    now: number,
  ): Promise<Array<{ id: string; url: string }>>;
  appendLinkAttachments(
    tx: SqliteExecutor,
    momentId: string,
    links: Array<{ id: string; url: string; domain: string | null }>,
    now: number,
  ): Promise<void>;
  getAttachmentPreview(
    tx: SqliteExecutor,
    attachmentId: string,
  ): Promise<{ moment_id: string; title: string | null; domain: string | null } | null>;
  updateAttachmentPreview(
    tx: SqliteExecutor,
    attachmentId: string,
    preview: { title: string | null; domain: string | null },
  ): Promise<void>;
  listTagNames(tx: SqliteExecutor, momentId: string): Promise<string[]>;
  replaceTags(tx: SqliteExecutor, momentId: string, tags: string[], now: number): Promise<void>;
  rebuildFts(tx: SqliteExecutor, momentId: string): Promise<void>;
}

export interface MomentLifecycleRepo {
  findTombstonedByClientEventId(
    tx: SqliteExecutor,
    clientEventId: string,
  ): Promise<{ id: string; purged: boolean } | null>;
  consumePendingUploads(tx: SqliteExecutor, r2Keys: string[]): Promise<void>;
  deleteMoment(tx: SqliteExecutor, id: string, now: number): Promise<boolean>;
  restoreMoment(tx: SqliteExecutor, id: string, now: number): Promise<RestoreMomentResult>;
}

export interface MomentServiceDeps {
  repo: MomentRepo;
  lifecycle: MomentLifecycleRepo;
  now: () => number;
  isValidMediaKey: (key: string) => boolean;
  extractDomain: (url: string) => string | null;
}

export class MomentService {
  constructor(private readonly deps: MomentServiceDeps) {}

  validateAttachments(attachments?: MomentAttachmentInput[]): void {
    for (const att of attachments ?? []) {
      if (att.kind !== "link" && !this.deps.isValidMediaKey(att.r2_key)) {
        throw badRequest("附件引用不合法");
      }
    }
  }

  validateCreateInput(input: CreateMomentRequest): void {
    this.validateAttachments(input.attachments);
    if (!input.content?.trim() && !input.attachments?.length) {
      throw badRequest("内容或附件不能为空");
    }
  }

  /**
   * 集中执行写入校验、client_event_id 幂等/墓碑裁决、行内标签与裸链接提取及落库顺序。
   * 冻结门禁、串行锁、事务开启与提交后广播仍由 UserHub 负责。
   */
  async create(tx: SqliteExecutor, input: CreateMomentRequest): Promise<CreateMomentResult> {
    this.validateCreateInput(input);
    const { repo, lifecycle } = this.deps;

    if (input.client_event_id) {
      const existing = await repo.findByClientEventId(tx, input.client_event_id);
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
        const mapped = await repo.getMoment(tx, existing.id);
        if (mapped) return { moment: mapped, linksToEnrich: [], deduplicated: true };
      }
      const tombstoned = await lifecycle.findTombstonedByClientEventId(tx, input.client_event_id);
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

    const now = this.deps.now();
    const content = input.content?.trim() ?? "";
    const id = newId("mom");
    const happenedAt = parseTimestampOrNow(input.happened_at, now);
    const resolvedThreadId = await repo.resolveOrCreateThreadId(
      tx,
      input.thread_id,
      input.thread_title,
      now,
    );

    await repo.insertMoment(tx, {
      id,
      content,
      happenedAt,
      pinned: input.pinned ? 1 : 0,
      threadId: resolvedThreadId,
      clientEventId: input.client_event_id ?? null,
      now,
    });

    if (resolvedThreadId) {
      await repo.touchThread(tx, resolvedThreadId, now);
    }

    const attachmentRows = buildAttachmentRows(content, input.attachments, this.deps.extractDomain);
    const linksToEnrich = await repo.insertAttachments(tx, id, attachmentRows, now);
    await lifecycle.consumePendingUploads(
      tx,
      attachmentRows.map((item) => item.r2_key ?? ""),
    );

    const mergedTags = [...(input.tags ?? []), ...extractInlineTags(content)];
    if (mergedTags.length > 0) {
      await repo.replaceTags(tx, id, mergedTags, now);
    }

    await repo.rebuildFts(tx, id);
    const moment = await repo.getMoment(tx, id);
    if (!moment) throw new Error(`新建 Moment 读回失败: ${id}`);
    return { moment, linksToEnrich, deduplicated: false };
  }

  /**
   * 更新 Moment 正文、时间、线索、附件与标签；编辑附件时保留同 URL 已抓取标题。
   */
  async update(
    tx: SqliteExecutor,
    id: string,
    input: UpdateMomentRequest,
  ): Promise<{ moment: Moment; linksToEnrich: Array<{ id: string; url: string }> } | null> {
    this.validateAttachments(input.attachments);
    const { repo, lifecycle } = this.deps;
    const row = await repo.getMomentRow(tx, id);
    if (!row || row.deleted_at !== null) return null;

    const now = this.deps.now();
    const nextContent = input.content?.trim() ?? row.content;
    const nextHappenedAt =
      input.happened_at !== undefined
        ? parseTimestampOrNow(input.happened_at, row.happened_at)
        : row.happened_at;
    const nextPinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : row.pinned;
    let nextThreadId = row.thread_id;
    if (input.thread_id !== undefined) {
      nextThreadId =
        input.thread_id === null ? null : await repo.findActiveThreadId(tx, input.thread_id);
    }

    let linksToEnrich: Array<{ id: string; url: string }> = [];
    await repo.updateMomentRow(tx, {
      id,
      content: nextContent,
      happenedAt: nextHappenedAt,
      pinned: nextPinned,
      threadId: nextThreadId,
      now,
    });

    if (input.attachments !== undefined) {
      // 保留相同 URL 已抓取的链接标题，避免无关编辑触发重复抓取或丢失标题。
      const existingLinks = await repo.listLinkAttachments(tx, id);
      const titleByUrl = new Map<string, string>();
      for (const el of existingLinks) {
        if (el.url && el.title) titleByUrl.set(el.url, el.title);
      }
      await repo.deleteAttachments(tx, id);
      const rowsToInsert = buildAttachmentRows(
        nextContent,
        input.attachments,
        this.deps.extractDomain,
      ).map((item) =>
        item.kind === "link" && item.url && !item.title && titleByUrl.has(item.url)
          ? { ...item, title: titleByUrl.get(item.url)! }
          : item,
      );
      linksToEnrich = await repo.insertAttachments(tx, id, rowsToInsert, now);
      await lifecycle.consumePendingUploads(
        tx,
        rowsToInsert.map((item) => item.r2_key ?? ""),
      );
    } else if (input.content !== undefined) {
      const existingLinks = await repo.listLinkAttachments(tx, id);
      const existingUrls = new Set(existingLinks.map((l) => l.url).filter(Boolean));
      const newLinks: Array<{ id: string; url: string; domain: string | null }> = [];
      for (const bareUrl of extractBareUrls(nextContent)) {
        if (existingUrls.has(bareUrl)) continue;
        existingUrls.add(bareUrl);
        const attId = newId("att");
        newLinks.push({ id: attId, url: bareUrl, domain: this.deps.extractDomain(bareUrl) });
        linksToEnrich.push({ id: attId, url: bareUrl });
      }
      if (newLinks.length > 0) {
        await repo.appendLinkAttachments(tx, id, newLinks, now);
      }
    }

    if (input.tags !== undefined) {
      await repo.replaceTags(tx, id, input.tags, now);
    } else if (input.content !== undefined) {
      const inlineTags = extractInlineTags(nextContent);
      if (inlineTags.length > 0) {
        const existingTags = await repo.listTagNames(tx, id);
        await repo.replaceTags(tx, id, [...existingTags, ...inlineTags], now);
      }
    }

    if (nextThreadId) {
      await repo.touchThread(tx, nextThreadId, now);
    }
    await repo.rebuildFts(tx, id);
    const moment = await repo.getMoment(tx, id);
    if (!moment) throw new Error(`更新 Moment 读回失败: ${id}`);
    return { moment, linksToEnrich };
  }

  /** 仅回填仍为空的链接标题或域名，并在发生变更时重建 FTS。 */
  async applyLinkPreview(
    tx: SqliteExecutor,
    attachmentId: string,
    preview: { title: string | null; domain: string | null },
  ): Promise<MomentLinkPreviewResult> {
    const { repo } = this.deps;
    const row = await repo.getAttachmentPreview(tx, attachmentId);
    if (!row) return { updated: false, momentId: null };
    const nextTitle = row.title || preview.title;
    const nextDomain = row.domain || preview.domain;
    if (nextTitle === row.title && nextDomain === row.domain) {
      return { updated: false, momentId: row.moment_id };
    }
    await repo.updateAttachmentPreview(tx, attachmentId, {
      title: nextTitle,
      domain: nextDomain,
    });
    await repo.rebuildFts(tx, row.moment_id);
    return { updated: true, momentId: row.moment_id };
  }

  delete(tx: SqliteExecutor, id: string): Promise<boolean> {
    return this.deps.lifecycle.deleteMoment(tx, id, this.deps.now());
  }

  restore(tx: SqliteExecutor, id: string): Promise<RestoreMomentResult> {
    return this.deps.lifecycle.restoreMoment(tx, id, this.deps.now());
  }
}
