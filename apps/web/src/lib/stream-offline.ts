import type { CreateStreamEntryRequest } from "@shiguang/shared";

export interface OfflineStreamCapture {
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

const DB_NAME = "shiguang_stream_offline_v1";
const DB_VERSION = 1;
const STORE_NAME = "pending_captures";

const memoryStore = new Map<string, OfflineStreamCapture>();
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const listener of listeners) listener();
};

export const subscribeOfflineCaptures = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const hasIndexedDb = (): boolean =>
  typeof indexedDB !== "undefined" && indexedDB !== null && typeof indexedDB.open === "function";

const openDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "client_event_id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });

const withStore = async <T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> => {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const store = tx.objectStore(STORE_NAME);
    const req = run(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
    tx.oncomplete = () => db.close();
    tx.onerror = () => db.close();
    tx.onabort = () => db.close();
  });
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

export const listOfflineCaptures = async (): Promise<OfflineStreamCapture[]> => {
  let items: OfflineStreamCapture[];
  if (!hasIndexedDb()) {
    items = [...memoryStore.values()];
  } else {
    try {
      items =
        (await withStore<OfflineStreamCapture[]>("readonly", (store) => store.getAll())) ?? [];
    } catch {
      items = [...memoryStore.values()];
    }
  }
  return items.sort((a, b) => Date.parse(b.happened_at) - Date.parse(a.happened_at));
};

export const enqueueOfflineCapture = async (
  item: OfflineStreamCapture,
): Promise<OfflineStreamCapture> => {
  memoryStore.set(item.client_event_id, item);
  if (hasIndexedDb()) {
    try {
      await withStore("readwrite", (store) => store.put(item));
    } catch {
      // Keep in-memory copy as fallback.
    }
  }
  notify();
  return item;
};

export const removeOfflineCapture = async (clientEventId: string): Promise<void> => {
  memoryStore.delete(clientEventId);
  if (hasIndexedDb()) {
    try {
      await withStore("readwrite", (store) => store.delete(clientEventId));
    } catch {
      // Ignore storage deletion errors.
    }
  }
  notify();
};

export const clearOfflineCapturesForTest = async (): Promise<void> => {
  memoryStore.clear();
  if (hasIndexedDb()) {
    try {
      await withStore("readwrite", (store) => store.clear());
    } catch {
      // Ignore.
    }
  }
  notify();
};

export const toCreateStreamRequest = (item: OfflineStreamCapture): CreateStreamEntryRequest => {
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

let flushPromise: Promise<{ flushed: number; failed: number }> | null = null;

export const flushOfflineCaptures = async (
  send: (input: CreateStreamEntryRequest) => Promise<unknown>,
): Promise<{ flushed: number; failed: number }> => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { flushed: 0, failed: 0 };
  }
  if (flushPromise) return flushPromise;

  flushPromise = (async () => {
    const items = await listOfflineCaptures();
    if (items.length === 0) return { flushed: 0, failed: 0 };

    let flushed = 0;
    let failed = 0;
    // Flush oldest-first so ordering remains natural on replay.
    for (const item of [...items].reverse()) {
      try {
        await send(toCreateStreamRequest(item));
        await removeOfflineCapture(item.client_event_id);
        flushed += 1;
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : "同步失败";
        await enqueueOfflineCapture({ ...item, error: message });
        if (isLikelyNetworkError(error)) break;
      }
    }
    return { flushed, failed };
  })().finally(() => {
    flushPromise = null;
  });

  return flushPromise;
};
