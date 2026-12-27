export type HandoffItemKind = "moment" | "thread" | "artifact";

export interface PendingHandoffItem {
  id: string;
  kind: HandoffItemKind;
  preview: string;
  version?: number;
}

const STORAGE_KEY = "shiguang:pending-handoff";
const DRAFT_KEY = "shiguang:chat-draft";
const MAX_ITEMS = 20;

const handoffListeners = new Set<() => void>();
const draftListeners = new Set<(draft: string) => void>();

const notifyHandoff = (): void => {
  for (const listener of handoffListeners) listener();
};

const isHandoffItem = (value: unknown): value is PendingHandoffItem => {
  if (!value || typeof value !== "object") return false;
  const item = value as { id?: unknown; kind?: unknown; preview?: unknown; version?: unknown };
  if (typeof item.id !== "string" || typeof item.preview !== "string") return false;
  if (item.kind !== "moment" && item.kind !== "thread" && item.kind !== "artifact") {
    return false;
  }
  if (
    item.version !== undefined &&
    (typeof item.version !== "number" || !Number.isSafeInteger(item.version) || item.version < 1)
  ) {
    return false;
  }
  return true;
};

const normalizeItem = (item: PendingHandoffItem): PendingHandoffItem => ({
  id: item.id,
  kind: item.kind,
  preview: item.preview,
  ...(item.version !== undefined ? { version: item.version } : {}),
});

export const handoffItemKey = (item: PendingHandoffItem): string =>
  item.kind === "artifact"
    ? `${item.kind}:${item.id}@${item.version ?? ""}`
    : `${item.kind}:${item.id}`;

export const readPendingHandoff = (): PendingHandoffItem[] => {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isHandoffItem).map(normalizeItem).slice(0, MAX_ITEMS);
  } catch {
    return [];
  }
};

export const writePendingHandoff = (items: PendingHandoffItem[]): void => {
  if (items.length === 0) {
    sessionStorage.removeItem(STORAGE_KEY);
    notifyHandoff();
    return;
  }
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(items.map(normalizeItem).slice(0, MAX_ITEMS)));
  notifyHandoff();
};

export const clearPendingHandoff = (): void => {
  sessionStorage.removeItem(STORAGE_KEY);
  notifyHandoff();
};

export const mergePendingHandoff = (
  current: PendingHandoffItem[],
  next: PendingHandoffItem[],
): PendingHandoffItem[] => {
  const seen = new Set(current.map((item) => handoffItemKey(normalizeItem(item))));
  const merged = current.map(normalizeItem);
  for (const raw of next) {
    const item = normalizeItem(raw);
    const key = handoffItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged.slice(0, MAX_ITEMS);
};

export const subscribePendingHandoff = (listener: () => void): (() => void) => {
  handoffListeners.add(listener);
  return () => {
    handoffListeners.delete(listener);
  };
};

export const emitChatDraft = (draft: string): void => {
  if (!draft.trim()) return;
  sessionStorage.setItem(DRAFT_KEY, draft);
  for (const listener of draftListeners) listener(draft);
};

export const consumeChatDraft = (): string | null => {
  const draft = sessionStorage.getItem(DRAFT_KEY);
  if (!draft) return null;
  sessionStorage.removeItem(DRAFT_KEY);
  return draft;
};

export const subscribeChatDraft = (listener: (draft: string) => void): (() => void) => {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
};
