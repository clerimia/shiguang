export interface PendingHandoffItem {
  id: string;
  preview: string;
}

const STORAGE_KEY = "shiguang:pending-handoff";
const MAX_ITEMS = 20;

const isHandoffItem = (value: unknown): value is PendingHandoffItem => {
  if (!value || typeof value !== "object") return false;
  const item = value as { id?: unknown; preview?: unknown };
  return typeof item.id === "string" && typeof item.preview === "string";
};

export const readPendingHandoff = (): PendingHandoffItem[] => {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isHandoffItem).slice(0, MAX_ITEMS);
  } catch {
    return [];
  }
};

export const writePendingHandoff = (items: PendingHandoffItem[]): void => {
  if (items.length === 0) {
    sessionStorage.removeItem(STORAGE_KEY);
    return;
  }
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_ITEMS)));
};

export const clearPendingHandoff = (): void => {
  sessionStorage.removeItem(STORAGE_KEY);
};

export const mergePendingHandoff = (
  current: PendingHandoffItem[],
  next: PendingHandoffItem[],
): PendingHandoffItem[] => {
  const seen = new Set(current.map((item) => item.id));
  const merged = [...current];
  for (const item of next) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged.slice(0, MAX_ITEMS);
};
