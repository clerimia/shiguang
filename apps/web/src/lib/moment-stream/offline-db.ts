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
  /** 旧版记录携带非链接附件时置位，阻止降级为纯文本离线重放。 */
  blocked_media?: boolean;
  attachments?: unknown[];
  uploads?: unknown[];
}

export interface PendingMomentStorage {
  list(): Promise<PendingMoment[]>;
  put(item: PendingMoment): Promise<void>;
  remove(clientEventId: string): Promise<void>;
  listDeleted?(): Promise<string[]>;
  markDeleted?(clientEventId: string): Promise<void>;
}

const OFFLINE_DB_NAME = "shiguang_pending_moments";
const OFFLINE_DB_VERSION = 2;
const OFFLINE_STORE_NAME = "pending_captures";
const OFFLINE_TOMBSTONE_STORE = "deleted_events";

const LEGACY_MEDIA_ERROR = "含附件的旧版记录无法自动补传，请手动处理";

export const hasIndexedDb = (): boolean =>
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
          // 旧库使用其他 keyPath 或外置键：先读全量再在升级事务内原子重建，避免丢记录。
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
          // 就地升级旧队列记录，保留原始 ID 与 occurred_at/happened_at。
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
      // 回滚保护：旧客户端打开更高版本库时直接按当前版本重开，避免强行降级或清库。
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

export const openObjectStoreDb = (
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

export const createIndexedDbOfflineStorage = (): PendingMomentStorage => {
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
          // 写入 IndexedDB 失败时保留内存副本兜底。
        }
      }
    },
    async remove(clientEventId) {
      fallback.delete(clientEventId);
      if (hasIndexedDb()) {
        try {
          await withOfflineStore(OFFLINE_STORE_NAME, "readwrite", (s) => s.delete(clientEventId));
        } catch {
          // 忽略存储删除错误，内存集合已移除。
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
          // 写入墓碑失败时保留内存墓碑兜底。
        }
        try {
          await withOfflineStore(OFFLINE_STORE_NAME, "readwrite", (s) => s.delete(clientEventId));
        } catch {
          // 忽略回滚库上的删除异常。
        }
      }
    },
  };
};
