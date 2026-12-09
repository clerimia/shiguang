export interface PendingHandoffItem {
  id: string;
  preview: string;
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
    notifyHandoff();
    return;
  }
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_ITEMS)));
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
  const seen = new Set(current.map((item) => item.id));
  const merged = [...current];
  for (const item of next) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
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
