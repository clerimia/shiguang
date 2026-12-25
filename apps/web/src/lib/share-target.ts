export interface SharedTargetPayload {
  text: string;
  url: string | null;
  title: string | null;
  files: File[];
}

const DB_NAME = "shiguang_share_target_v1";
const DB_VERSION = 1;
const STORE_NAME = "incoming";
const RECORD_KEY = "latest";

const hasIndexedDb = (): boolean =>
  typeof indexedDB !== "undefined" && indexedDB !== null && typeof indexedDB.open === "function";

const openDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });

export const consumeSharedPayload = async (): Promise<SharedTargetPayload | null> => {
  if (!hasIndexedDb()) return null;
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    const record = await new Promise<Partial<SharedTargetPayload> | undefined>(
      (resolve, reject) => {
        const tx = db!.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const getReq = store.get(RECORD_KEY);
        getReq.onsuccess = () => {
          const value = getReq.result as Partial<SharedTargetPayload> | undefined;
          if (value) store.delete(RECORD_KEY);
          resolve(value);
        };
        getReq.onerror = () => reject(getReq.error);
      },
    );
    if (!record) return null;
    const files = Array.isArray(record.files)
      ? record.files.filter((item): item is File => item instanceof File)
      : [];
    const text = [record.title, record.text].filter(Boolean).join("\n").trim();
    const url = typeof record.url === "string" && record.url.trim() ? record.url.trim() : null;
    if (!text && !url && files.length === 0) return null;
    return { text, url, title: record.title ?? null, files };
  } catch {
    return null;
  } finally {
    db?.close();
  }
};
