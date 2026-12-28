import type {
  CreateMomentRequest,
  Moment,
  MomentAttachment,
  MomentAttachmentKind,
  MomentMediaUploadResponse,
  ThreadSummary,
} from "@shiguang/shared";
import { api } from "./api";
import {
  attachmentToInput,
  compressImageIfNeeded,
  extractDomain,
  isImageFile,
  normalizeTagName,
} from "./stream-helpers";
import { dayKey } from "./utils";

export type UploadedMomentAttachment = MomentAttachment & MomentMediaUploadResponse;

export interface PendingMoment {
  client_event_id: string;
  happened_at: string;
  created_at: string;
  content: string;
  tags: string[];
  pinned: boolean;
  thread_id?: string;
  thread_title?: string;
  links: Array<{ url: string; title?: string }>;
  error?: string;
}

export interface SharedTargetPayload {
  text: string;
  url: string | null;
  title: string | null;
  files: File[];
}

export type MomentDraftInput = Omit<PendingMoment, "created_at" | "client_event_id" | "error"> & {
  uploads: UploadedMomentAttachment[];
};

export type MomentSendFn = (input: CreateMomentRequest) => Promise<unknown>;

export interface OfflineFilterOptions {
  pillKind: "all" | "pinned" | "threads" | "tag";
  activeTag?: string;
  kindFilter: MomentAttachmentKind | "all";
  selectedDate: string | null;
  search: string;
}

export interface PendingMomentEntry {
  item: PendingMoment;
  entry: Moment;
}

export interface PendingMomentStorage {
  list(): Promise<PendingMoment[]>;
  put(item: PendingMoment): Promise<void>;
  remove(clientEventId: string): Promise<void>;
}

export interface ShareTargetStorage {
  consume(): Promise<Partial<SharedTargetPayload> | null>;
}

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

const OFFLINE_DB_NAME = "shiguang_pending_moments";
const OFFLINE_STORE_NAME = "pending_captures";
const SHARE_DB_NAME = "shiguang_share_target";
const SHARE_STORE_NAME = "incoming";
const SHARE_RECORD_KEY = "latest";

const hasIndexedDb = (): boolean =>
  typeof indexedDB !== "undefined" && indexedDB !== null && typeof indexedDB.open === "function";

const openObjectStoreDb = (
  dbName: string,
  storeName: string,
  keyPath?: string,
): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName, keyPath ? { keyPath } : undefined);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });

const withObjectStore = async <T>(
  config: { dbName: string; storeName: string; keyPath?: string },
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> => {
  const db = await openObjectStoreDb(config.dbName, config.storeName, config.keyPath);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(config.storeName, mode);
    const store = tx.objectStore(config.storeName);
    const req = run(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
    tx.oncomplete = () => db.close();
    tx.onerror = () => db.close();
    tx.onabort = () => db.close();
  });
};

export const createInMemoryOfflineStorage = (
  initial: PendingMoment[] = [],
): PendingMomentStorage => {
  const items = new Map<string, PendingMoment>(initial.map((item) => [item.client_event_id, item]));
  return {
    async list() {
      return [...items.values()];
    },
    async put(item) {
      items.set(item.client_event_id, item);
    },
    async remove(clientEventId) {
      items.delete(clientEventId);
    },
  };
};

const createIndexedDbOfflineStorage = (): PendingMomentStorage => {
  const fallback = new Map<string, PendingMoment>();
  const config = {
    dbName: OFFLINE_DB_NAME,
    storeName: OFFLINE_STORE_NAME,
    keyPath: "client_event_id",
  };
  return {
    async list() {
      if (!hasIndexedDb()) return [...fallback.values()];
      try {
        return (await withObjectStore<PendingMoment[]>(config, "readonly", (s) => s.getAll())) ?? [];
      } catch {
        return [...fallback.values()];
      }
    },
    async put(item) {
      fallback.set(item.client_event_id, item);
      if (hasIndexedDb()) {
        try {
          await withObjectStore(config, "readwrite", (s) => s.put(item));
        } catch {
          // Keep in-memory copy as fallback.
        }
      }
    },
    async remove(clientEventId) {
      fallback.delete(clientEventId);
      if (hasIndexedDb()) {
        try {
          await withObjectStore(config, "readwrite", (s) => s.delete(clientEventId));
        } catch {
          // Ignore storage deletion errors.
        }
      }
    },
  };
};

export const createInMemoryShareTargetStorage = (
  initial: Partial<SharedTargetPayload> | null = null,
): ShareTargetStorage => {
  let current = initial;
  return {
    async consume() {
      const value = current;
      current = null;
      return value;
    },
  };
};

const createIndexedDbShareTargetStorage = (): ShareTargetStorage => {
  const config = { dbName: SHARE_DB_NAME, storeName: SHARE_STORE_NAME };
  return {
    async consume() {
      if (!hasIndexedDb()) return null;
      let db: IDBDatabase | null = null;
      try {
        db = await openObjectStoreDb(config.dbName, config.storeName);
        return await new Promise<Partial<SharedTargetPayload> | null>((resolve, reject) => {
          const tx = db!.transaction(config.storeName, "readwrite");
          const store = tx.objectStore(config.storeName);
          const getReq = store.get(SHARE_RECORD_KEY);
          getReq.onsuccess = () => {
            const value = getReq.result as Partial<SharedTargetPayload> | undefined;
            if (value) store.delete(SHARE_RECORD_KEY);
            resolve(value ?? null);
          };
          getReq.onerror = () => reject(getReq.error);
        });
      } catch {
        return null;
      } finally {
        db?.close();
      }
    },
  };
};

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

export const offlineToEntry = (item: PendingMoment, threads: ThreadSummary[]): Moment => {
  const matchedThread = item.thread_id
    ? threads.find((thread) => thread.id === item.thread_id)
    : undefined;
  return {
    id: `offline_${item.client_event_id}`,
    content: item.content,
    thread_id: item.thread_id ?? null,
    thread_title: matchedThread?.title ?? item.thread_title ?? null,
    thread_moment_count: matchedThread?.moment_count ?? 0,
    attachments: item.links.map((link, idx) => ({
      id: `offline_link_${item.client_event_id}_${idx}`,
      kind: "link" as const,
      r2_key: null,
      url: link.url,
      filename: null,
      mime_type: null,
      size_bytes: null,
      duration_ms: null,
      width: null,
      height: null,
      title: link.title ?? null,
      domain: extractDomain(link.url),
    })),
    tags: item.tags,
    pinned: item.pinned,
    happened_at: item.happened_at,
    client_event_id: item.client_event_id,
    created_at: item.created_at,
    updated_at: item.created_at,
  };
};

export const filterAndProjectOfflineEntries = (
  pendingItems: PendingMoment[],
  serverEntries: Moment[],
  threads: ThreadSummary[],
  filters: OfflineFilterOptions,
): PendingMomentEntry[] => {
  const serverClientIds = new Set(
    serverEntries.map((entry) => entry.client_event_id).filter(Boolean),
  );
  const query = filters.search.trim().toLowerCase();

  return pendingItems
    .filter((item) => !serverClientIds.has(item.client_event_id))
    .filter((item) => {
      if (filters.pillKind === "pinned" && !item.pinned) return false;
      if (
        filters.pillKind === "tag" &&
        filters.activeTag &&
        !item.tags.map(normalizeTagName).includes(filters.activeTag)
      ) {
        return false;
      }
      if (
        filters.kindFilter === "image" ||
        filters.kindFilter === "audio" ||
        filters.kindFilter === "file"
      ) {
        return false;
      }
      if (filters.kindFilter === "link" && item.links.length === 0) return false;
      if (filters.selectedDate && dayKey(item.happened_at) !== filters.selectedDate) return false;
      if (query) {
        const hit =
          item.content.toLowerCase().includes(query) ||
          item.tags.some((t) => t.toLowerCase().includes(query)) ||
          item.links.some(
            (l) =>
              l.url.toLowerCase().includes(query) ||
              (l.title?.toLowerCase().includes(query) ?? false),
          );
        if (!hit) return false;
      }
      return true;
    })
    .map((item) => ({ item, entry: offlineToEntry(item, threads) }));
};

export const mergeTimelineEntries = (
  pendingPairs: PendingMomentEntry[],
  serverEntries: Moment[],
): Moment[] =>
  [...pendingPairs.map((pair) => pair.entry), ...serverEntries].sort(
    (a, b) => Date.parse(b.happened_at) - Date.parse(a.happened_at),
  );

const normalizeSharedPayload = (
  record: Partial<SharedTargetPayload> | null,
): SharedTargetPayload | null => {
  if (!record) return null;
  const files = Array.isArray(record.files)
    ? record.files.filter((item): item is File => item instanceof File)
    : [];
  const text = [record.title, record.text].filter(Boolean).join("\n").trim();
  const url = typeof record.url === "string" && record.url.trim() ? record.url.trim() : null;
  if (!text && !url && files.length === 0) return null;
  return { text, url, title: record.title ?? null, files };
};

export const uploadMomentAttachment = async (
  raw: File,
  durationMs?: number,
): Promise<UploadedMomentAttachment> => {
  const file = isImageFile(raw) ? await compressImageIfNeeded(raw) : raw;
  const result = await api.uploadMomentMedia(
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

export function createMomentStreamStore(options: MomentStreamStoreOptions = {}): MomentStreamStore {
  const offlineStorage = options.offlineStorage ?? createIndexedDbOfflineStorage();
  const shareTargetStorage = options.shareTargetStorage ?? createIndexedDbShareTargetStorage();
  const isOnline =
    options.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const defaultSend: MomentSendFn = options.send ?? ((input) => api.createMoment(input));
  const createId = options.createId ?? (() => crypto.randomUUID());
  const now = options.now ?? (() => new Date().toISOString());

  const listeners = new Set<() => void>();
  let flushPromise: Promise<{ flushed: number; failed: number }> | null = null;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const listPending = async (): Promise<PendingMoment[]> => {
    const items = await offlineStorage.list();
    return [...items].sort((a, b) => Date.parse(b.happened_at) - Date.parse(a.happened_at));
  };

  const enqueuePending = async (item: PendingMoment): Promise<PendingMoment> => {
    await offlineStorage.put(item);
    notify();
    return item;
  };

  const removePending = async (clientEventId: string): Promise<void> => {
    await offlineStorage.remove(clientEventId);
    notify();
  };

  // Freeze capture identity and time before the first request, including a lost response.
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
      // The local queue does not own uploaded media. Never replay only part of a Moment.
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
    flushPromise = (async () => {
      const items = await listPending();
      if (items.length === 0) return { flushed: 0, failed: 0 };

      let flushed = 0;
      let failed = 0;
      // Flush oldest-first so ordering remains natural on replay.
      for (const item of [...items].reverse()) {
        try {
          await send(toCreateMomentRequest(item));
          await removePending(item.client_event_id);
          flushed += 1;
        } catch (error) {
          failed += 1;
          const message = error instanceof Error ? error.message : "同步失败";
          await enqueuePending({ ...item, error: message });
          if (isLikelyNetworkError(error)) break;
        }
      }
      return { flushed, failed };
    })().finally(() => {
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

export const momentStreamStore = createMomentStreamStore();

export const subscribeOfflineCaptures = momentStreamStore.subscribe;
export const listOfflineCaptures = momentStreamStore.listPending;
export const enqueueOfflineCapture = momentStreamStore.enqueuePending;
export const removeOfflineCapture = momentStreamStore.removePending;
export const flushOfflineCaptures = momentStreamStore.flush;
export const captureMoment = momentStreamStore.capture;
export const consumeSharedPayload = momentStreamStore.consumeSharedPayload;
