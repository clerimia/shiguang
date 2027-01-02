import { momentsApi } from "@/features/moments";
import type {
  CreateMomentRequest,
  Moment,
  MomentAttachment,
  MomentMediaUploadResponse,
  ThreadSummary,
} from "@shiguang/shared/moments";

import { attachmentToInput, compressImageIfNeeded, isImageFile } from "../stream-helpers";
import {
  createIndexedDbOfflineStorage,
  type PendingMoment,
  type PendingMomentStorage,
} from "./offline-db";
import {
  filterAndProjectOfflineEntries,
  mergeTimelineEntries,
  type OfflineFilterOptions,
  type PendingMomentEntry,
} from "./offline-projection";
import {
  createIndexedDbShareTargetStorage,
  normalizeSharedPayload,
  type SharedTargetPayload,
  type ShareTargetStorage,
} from "./share-target";

export type UploadedMomentAttachment = MomentAttachment & MomentMediaUploadResponse;

export type MomentDraftInput = Omit<
  PendingMoment,
  "created_at" | "client_event_id" | "error" | "blocked_media" | "attachments" | "uploads"
> & {
  uploads: UploadedMomentAttachment[];
};

export type MomentSendFn = (input: CreateMomentRequest) => Promise<unknown>;

export interface MomentStreamStoreOptions {
  offlineStorage?: PendingMomentStorage;
  shareTargetStorage?: ShareTargetStorage;
  isOnline?: () => boolean;
  send?: MomentSendFn;
  createId?: () => string;
  now?: () => string;
}

export interface MomentStreamStore {
  subscribe(listener: () => void): () => void;
  listPending(): Promise<PendingMoment[]>;
  enqueuePending(item: PendingMoment): Promise<PendingMoment>;
  removePending(clientEventId: string): Promise<void>;
  capture(draft: MomentDraftInput, sendOverride?: MomentSendFn): Promise<"saved" | "queued">;
  flush(sendOverride?: MomentSendFn): Promise<{ flushed: number; failed: number }>;
  consumeSharedPayload(): Promise<SharedTargetPayload | null>;
  projectVisibleOffline(
    pendingItems: PendingMoment[],
    serverEntries: Moment[],
    threads: ThreadSummary[],
    filters: OfflineFilterOptions,
  ): PendingMomentEntry[];
  mergeEntries(pendingPairs: PendingMomentEntry[], serverEntries: Moment[]): Moment[];
}

const FLUSH_LOCK_NAME = "shiguang-offline-flush";

export const isLikelyNetworkError = (error: unknown): boolean => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (error instanceof TypeError) return true;
  if (
    error instanceof Error &&
    /failed to fetch|network|offline|load failed/i.test(error.message)
  ) {
    return true;
  }
  return false;
};

const isServerDeletedError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  return status === 410 || code === "MOMENT_DELETED" || code === "GONE";
};

export const toCreateMomentRequest = (item: PendingMoment): CreateMomentRequest => {
  const attachments = item.links.map((link) => ({
    kind: "link" as const,
    url: link.url,
    ...(link.title ? { title: link.title } : {}),
  }));
  return {
    ...(item.content.trim() ? { content: item.content.trim() } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(item.tags.length > 0 ? { tags: item.tags } : {}),
    happened_at: item.happened_at,
    pinned: item.pinned,
    ...(item.thread_id ? { thread_id: item.thread_id } : {}),
    ...(item.thread_title && !item.thread_id ? { thread_title: item.thread_title } : {}),
    client_event_id: item.client_event_id,
  };
};

export const uploadMomentAttachment = async (
  raw: File,
  durationMs?: number,
): Promise<UploadedMomentAttachment> => {
  const file = isImageFile(raw) ? await compressImageIfNeeded(raw) : raw;
  const result = await momentsApi.uploadMomentMedia(
    file,
    durationMs === undefined ? undefined : { duration_ms: durationMs },
  );
  return {
    ...result,
    id: crypto.randomUUID(),
    filename: result.filename ?? file.name,
    width: null,
    height: null,
    title: null,
    domain: null,
  };
};

const runWithFlushLock = async <T>(work: () => Promise<T>): Promise<T> => {
  const locks =
    typeof navigator !== "undefined"
      ? (
          navigator as Navigator & {
            locks?: { request<R>(name: string, fn: () => Promise<R>): Promise<R> };
          }
        ).locks
      : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(FLUSH_LOCK_NAME, work);
  }
  return work();
};

export function createMomentStreamStore(options: MomentStreamStoreOptions = {}): MomentStreamStore {
  const offlineStorage = options.offlineStorage ?? createIndexedDbOfflineStorage();
  const shareTargetStorage = options.shareTargetStorage ?? createIndexedDbShareTargetStorage();
  const isOnline =
    options.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const defaultSend: MomentSendFn = options.send ?? ((input) => momentsApi.createMoment(input));
  const createId = options.createId ?? (() => crypto.randomUUID());
  const now = options.now ?? (() => new Date().toISOString());

  const listeners = new Set<() => void>();
  const deletedInMemory = new Set<string>();
  let flushPromise: Promise<{ flushed: number; failed: number }> | null = null;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const getDeletedSet = async (): Promise<Set<string>> => {
    const ids = new Set<string>(deletedInMemory);
    if (offlineStorage.listDeleted) {
      for (const id of await offlineStorage.listDeleted()) ids.add(id);
    }
    return ids;
  };

  const isDeleted = async (clientEventId: string): Promise<boolean> => {
    if (deletedInMemory.has(clientEventId)) return true;
    return (await getDeletedSet()).has(clientEventId);
  };

  const listPending = async (): Promise<PendingMoment[]> => {
    const [items, deleted] = await Promise.all([offlineStorage.list(), getDeletedSet()]);
    return items
      .filter((item) => !deleted.has(item.client_event_id))
      .sort((a, b) => Date.parse(b.happened_at) - Date.parse(a.happened_at));
  };

  const enqueuePending = async (item: PendingMoment): Promise<PendingMoment> => {
    if (await isDeleted(item.client_event_id)) return item;
    await offlineStorage.put(item);
    notify();
    return item;
  };

  const removePending = async (clientEventId: string): Promise<void> => {
    deletedInMemory.add(clientEventId);
    if (offlineStorage.markDeleted) {
      await offlineStorage.markDeleted(clientEventId);
    } else {
      await offlineStorage.remove(clientEventId);
    }
    notify();
  };

  // 在首次请求前锁定幂等 ID 与发生时间，确保响应丢失后重试仍指向同一条记录。
  const capture = async (
    { uploads, links, ...draft }: MomentDraftInput,
    sendOverride?: MomentSendFn,
  ): Promise<"saved" | "queued"> => {
    const send = sendOverride ?? defaultSend;
    const pending: PendingMoment = {
      ...draft,
      content: draft.content.trim(),
      thread_title: draft.thread_id ? undefined : draft.thread_title?.trim(),
      links: links.map(({ url, title }) => ({ url, title })),
      created_at: now(),
      client_event_id: createId(),
    };
    const request = toCreateMomentRequest(pending);
    if (uploads.length > 0) {
      // 本地离线队列不托管已上传媒体，避免重放时丢失附件变成纯文本记录。
      request.attachments = [...uploads.map(attachmentToInput), ...(request.attachments ?? [])];
      await send(request);
      return "saved";
    }
    if (isOnline()) {
      try {
        await send(request);
        return "saved";
      } catch (error) {
        if (!isLikelyNetworkError(error)) throw error;
      }
    }
    await enqueuePending(pending);
    return "queued";
  };

  const flush = async (
    sendOverride?: MomentSendFn,
  ): Promise<{ flushed: number; failed: number }> => {
    if (!isOnline()) return { flushed: 0, failed: 0 };
    if (flushPromise) return flushPromise;

    const send = sendOverride ?? defaultSend;
    flushPromise = runWithFlushLock(async () => {
      const items = await listPending();
      if (items.length === 0) return { flushed: 0, failed: 0 };

      let flushed = 0;
      let failed = 0;
      // 按时间正序补传，确保重放后时序自然。
      for (const item of [...items].reverse()) {
        if (item.blocked_media) {
          failed += 1;
          continue;
        }
        if (await isDeleted(item.client_event_id)) {
          await offlineStorage.remove(item.client_event_id);
          continue;
        }
        try {
          await send(toCreateMomentRequest(item));
          await offlineStorage.remove(item.client_event_id);
          notify();
          flushed += 1;
        } catch (error) {
          // 请求飞在途中时若用户已丢弃/删除该条目，严禁复活。
          if (await isDeleted(item.client_event_id)) {
            await offlineStorage.remove(item.client_event_id);
            notify();
            continue;
          }
          if (isServerDeletedError(error)) {
            await removePending(item.client_event_id);
            continue;
          }
          failed += 1;
          const message = error instanceof Error ? error.message : "同步失败";
          await enqueuePending({ ...item, error: message });
          if (isLikelyNetworkError(error)) break;
        }
      }
      return { flushed, failed };
    }).finally(() => {
      flushPromise = null;
    });

    return flushPromise;
  };

  const consumeSharedPayload = async (): Promise<SharedTargetPayload | null> => {
    const raw = await shareTargetStorage.consume();
    return normalizeSharedPayload(raw);
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listPending,
    enqueuePending,
    removePending,
    capture,
    flush,
    consumeSharedPayload,
    projectVisibleOffline: filterAndProjectOfflineEntries,
    mergeEntries: mergeTimelineEntries,
  };
}
