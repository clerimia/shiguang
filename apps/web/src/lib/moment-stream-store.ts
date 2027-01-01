import type {
  CreateMomentRequest,
  Moment,
  MomentAttachment,
  MomentAttachmentKind,
  MomentMediaUploadResponse,
  ThreadSummary,
} from "@shiguang/shared/moments";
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
  /** Set when a legacy record carried non-link attachments; prevents text-only downgrade. */
  blocked_media?: boolean;
  attachments?: unknown[];
  uploads?: unknown[];
}

export interface SharedTargetPayload {
  text: string;
  url: string | null;
  title: string | null;
  files: File[];
}

export type MomentDraftInput = Omit<
  PendingMoment,
  "created_at" | "client_event_id" | "error" | "blocked_media" | "attachments" | "uploads"
> & {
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
  listDeleted?(): Promise<string[]>;
  markDeleted?(clientEventId: string): Promise<void>;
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

export interface PreservedDraftSnapshot {
  saved_at: string;
  chat?: string;
  moment?: string;
}

const OFFLINE_DB_NAME = "shiguang_pending_moments";
const OFFLINE_DB_VERSION = 2;
const OFFLINE_STORE_NAME = "pending_captures";
const OFFLINE_TOMBSTONE_STORE = "deleted_events";
const SHARE_DB_NAME = "shiguang_share_target";
const SHARE_STORE_NAME = "incoming";
const SHARE_RECORD_KEY = "latest";
const PRESERVED_DRAFTS_KEY = "shiguang_preserved_drafts";
const FLUSH_LOCK_NAME = "shiguang-offline-flush";

const LEGACY_MEDIA_ERROR = "含附件的旧版记录无法自动补传，请手动处理";

const hasIndexedDb = (): boolean =>
  typeof indexedDB !== "undefined" && indexedDB !== null && typeof indexedDB.open === "function";

const isValidIso = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !Number.isNaN(Date.parse(value));

export const normalizeLegacyPendingMoment = (raw: unknown): PendingMoment | null => {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  const rawId = rec.client_event_id ?? rec.clientEventId ?? rec.id ?? rec.event_id;
  if (typeof rawId !== "string" || !rawId.trim()) return null;
  const client_event_id = rawId.trim();

  const rawHappenedAt = rec.happened_at ?? rec.occurred_at ?? rec.created_at;
  const happened_at = isValidIso(rawHappenedAt) ? rawHappenedAt.trim() : new Date(0).toISOString();
  const created_at = isValidIso(rec.created_at) ? rec.created_at.trim() : happened_at;

  const content = typeof rec.content === "string" ? rec.content : "";
  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
    : [];
  const pinned = Boolean(rec.pinned);
  const thread_id =
    typeof rec.thread_id === "string" && rec.thread_id.trim() ? rec.thread_id.trim() : undefined;
  const thread_title =
    typeof rec.thread_title === "string" && rec.thread_title.trim()
      ? rec.thread_title.trim()
      : undefined;

  const links: Array<{ url: string; title?: string }> = [];
  if (Array.isArray(rec.links)) {
    for (const item of rec.links) {
      if (!item || typeof item !== "object") continue;
      const url = (item as { url?: unknown }).url;
      const title = (item as { title?: unknown }).title;
      if (typeof url === "string" && url.trim()) {
        links.push({
          url: url.trim(),
          ...(typeof title === "string" && title.trim() ? { title: title.trim() } : {}),
        });
      }
    }
  }

  let hasNonLinkMedia = Boolean(rec.blocked_media) || Boolean(rec.has_attachments);
  if (Array.isArray(rec.uploads) && rec.uploads.length > 0) {
    hasNonLinkMedia = true;
  }
  if (Array.isArray(rec.attachments)) {
    for (const att of rec.attachments) {
      if (!att || typeof att !== "object") continue;
      const kind = (att as { kind?: unknown }).kind;
      const url = (att as { url?: unknown }).url;
      const title = (att as { title?: unknown }).title;
      if (kind === "link" && typeof url === "string" && url.trim()) {
        if (!links.some((link) => link.url === url.trim())) {
          links.push({
            url: url.trim(),
            ...(typeof title === "string" && title.trim() ? { title: title.trim() } : {}),
          });
        }
      } else {
        hasNonLinkMedia = true;
      }
    }
  }

  const error =
    typeof rec.error === "string" && rec.error.trim()
      ? rec.error
      : hasNonLinkMedia
        ? LEGACY_MEDIA_ERROR
        : undefined;

  return {
    client_event_id,
    happened_at,
    created_at,
    content,
    tags,
    pinned,
    ...(thread_id ? { thread_id } : {}),
    ...(thread_title ? { thread_title } : {}),
    links,
    ...(error ? { error } : {}),
    ...(hasNonLinkMedia ? { blocked_media: true } : {}),
    ...(hasNonLinkMedia && Array.isArray(rec.attachments) ? { attachments: rec.attachments } : {}),
    ...(hasNonLinkMedia && Array.isArray(rec.uploads) ? { uploads: rec.uploads } : {}),
  };
};

const openOfflineDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const tx = req.transaction;
      if (!db.objectStoreNames.contains(OFFLINE_STORE_NAME)) {
        db.createObjectStore(OFFLINE_STORE_NAME, { keyPath: "client_event_id" });
      } else {
        const legacyStore = tx!.objectStore(OFFLINE_STORE_NAME);
        if (legacyStore.keyPath !== "client_event_id") {
          // Legacy store used a different keyPath (e.g. "id") or out-of-line keys.
          // Read all records first, then recreate atomically inside onupgradeneeded with keyPath: "client_event_id".
          const getAllReq = legacyStore.getAll();
          getAllReq.onsuccess = () => {
            const rows = Array.isArray(getAllReq.result) ? getAllReq.result : [];
            const migratedRows = rows
              .map((row) => normalizeLegacyPendingMoment(row))
              .filter((row): row is PendingMoment => row !== null);
            db.deleteObjectStore(OFFLINE_STORE_NAME);
            const nextStore = db.createObjectStore(OFFLINE_STORE_NAME, {
              keyPath: "client_event_id",
            });
            for (const migrated of migratedRows) {
              nextStore.put(migrated);
            }
          };
        } else {
          // Upgrade legacy queue records in-place, preserving original ID and occurred_at/happened_at.
          const cursorReq = legacyStore.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const migrated = normalizeLegacyPendingMoment(cursor.value);
            if (migrated) {
              if (cursor.key === migrated.client_event_id) {
                cursor.update(migrated);
              } else {
                legacyStore.put(migrated);
                cursor.delete();
              }
            }
            cursor.continue();
          };
        }
      }
      if (!db.objectStoreNames.contains(OFFLINE_TOMBSTONE_STORE)) {
        db.createObjectStore(OFFLINE_TOMBSTONE_STORE, { keyPath: "client_event_id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      // Rollback safety: if an older client opens a newer DB version, reopen without forcing downgrade or wiping data.
      if (req.error?.name === "VersionError") {
        const fallbackReq = indexedDB.open(OFFLINE_DB_NAME);
        fallbackReq.onsuccess = () => resolve(fallbackReq.result);
        fallbackReq.onerror = () =>
          reject(fallbackReq.error ?? new Error("IndexedDB fallback open failed"));
        return;
      }
      reject(req.error ?? new Error("IndexedDB open failed"));
    };
  });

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

const withOfflineStore = async <T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> => {
  const db = await openOfflineDb();
  if (!db.objectStoreNames.contains(storeName)) {
    db.close();
    throw new Error(`Missing object store: ${storeName}`);
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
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
  const deleted = new Set<string>();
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
    async listDeleted() {
      return [...deleted.values()];
    },
    async markDeleted(clientEventId) {
      deleted.add(clientEventId);
      items.delete(clientEventId);
    },
  };
};

const createIndexedDbOfflineStorage = (): PendingMomentStorage => {
  const fallback = new Map<string, PendingMoment>();
  const fallbackDeleted = new Set<string>();
  return {
    async list() {
      if (!hasIndexedDb()) return [...fallback.values()];
      try {
        const raw =
          (await withOfflineStore<unknown[]>(OFFLINE_STORE_NAME, "readonly", (s) => s.getAll())) ??
          [];
        return raw
          .map((item) => normalizeLegacyPendingMoment(item))
          .filter((item): item is PendingMoment => item !== null);
      } catch {
        return [...fallback.values()];
      }
    },
    async put(item) {
      fallback.set(item.client_event_id, item);
      if (hasIndexedDb()) {
        try {
          await withOfflineStore(OFFLINE_STORE_NAME, "readwrite", (s) => s.put(item));
        } catch {
          // Keep in-memory copy as fallback.
        }
      }
    },
    async remove(clientEventId) {
      fallback.delete(clientEventId);
      if (hasIndexedDb()) {
        try {
          await withOfflineStore(OFFLINE_STORE_NAME, "readwrite", (s) => s.delete(clientEventId));
        } catch {
          // Ignore storage deletion errors.
        }
      }
    },
    async listDeleted() {
      if (!hasIndexedDb()) return [...fallbackDeleted.values()];
      try {
        const rows =
          (await withOfflineStore<Array<{ client_event_id: string }>>(
            OFFLINE_TOMBSTONE_STORE,
            "readonly",
            (s) => s.getAll(),
          )) ?? [];
        const ids = new Set<string>(fallbackDeleted);
        for (const row of rows) {
          if (row?.client_event_id) ids.add(row.client_event_id);
        }
        return [...ids];
      } catch {
        return [...fallbackDeleted.values()];
      }
    },
    async markDeleted(clientEventId) {
      fallbackDeleted.add(clientEventId);
      fallback.delete(clientEventId);
      if (hasIndexedDb()) {
        try {
          await withOfflineStore(OFFLINE_TOMBSTONE_STORE, "readwrite", (s) =>
            s.put({ client_event_id: clientEventId, deleted_at: new Date().toISOString() }),
          );
        } catch {
          // Keep in-memory tombstone fallback.
        }
        try {
          await withOfflineStore(OFFLINE_STORE_NAME, "readwrite", (s) => s.delete(clientEventId));
        } catch {
          // Ignore delete errors on rollback stores.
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

export const preserveUnsentDrafts = (): PreservedDraftSnapshot | null => {
  if (typeof document === "undefined" || typeof sessionStorage === "undefined") return null;
  const momentEl = document.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder*="记下此刻的想法"]',
  );
  const chatEl = document.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder*="聊天"], textarea[placeholder*="想聊什么"]',
  );
  const moment = momentEl?.value.trim() ? momentEl.value : undefined;
  const chat = chatEl?.value.trim() ? chatEl.value : undefined;
  if (!moment && !chat) return readPreservedDrafts();
  const snapshot: PreservedDraftSnapshot = {
    saved_at: new Date().toISOString(),
    ...(moment ? { moment } : {}),
    ...(chat ? { chat } : {}),
  };
  try {
    sessionStorage.setItem(PRESERVED_DRAFTS_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota errors.
  }
  return snapshot;
};

export const readPreservedDrafts = (): PreservedDraftSnapshot | null => {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(PRESERVED_DRAFTS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PreservedDraftSnapshot;
    if (!parsed || (!parsed.chat && !parsed.moment)) return null;
    return parsed;
  } catch {
    return null;
  }
};

export const clearPreservedDrafts = (): void => {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.removeItem(PRESERVED_DRAFTS_KEY);
  } catch {
    // Ignore storage errors.
  }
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
  const defaultSend: MomentSendFn = options.send ?? ((input) => api.createMoment(input));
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
    flushPromise = runWithFlushLock(async () => {
      const items = await listPending();
      if (items.length === 0) return { flushed: 0, failed: 0 };

      let flushed = 0;
      let failed = 0;
      // Flush oldest-first so ordering remains natural on replay.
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
          // Never resurrect an item discarded/deleted while this request was in flight.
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

export const momentStreamStore = createMomentStreamStore();

export const subscribeOfflineCaptures = momentStreamStore.subscribe;
export const listOfflineCaptures = momentStreamStore.listPending;
export const enqueueOfflineCapture = momentStreamStore.enqueuePending;
export const removeOfflineCapture = momentStreamStore.removePending;
export const flushOfflineCaptures = momentStreamStore.flush;
export const captureMoment = momentStreamStore.capture;
export const consumeSharedPayload = momentStreamStore.consumeSharedPayload;
