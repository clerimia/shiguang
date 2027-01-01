import { hasIndexedDb, openObjectStoreDb } from "./offline-db";

export interface SharedTargetPayload {
  text: string;
  url: string | null;
  title: string | null;
  files: File[];
}

export interface ShareTargetStorage {
  consume(): Promise<Partial<SharedTargetPayload> | null>;
}

const SHARE_DB_NAME = "shiguang_share_target";
const SHARE_STORE_NAME = "incoming";
const SHARE_RECORD_KEY = "latest";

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

export const createIndexedDbShareTargetStorage = (): ShareTargetStorage => {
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

export const normalizeSharedPayload = (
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
