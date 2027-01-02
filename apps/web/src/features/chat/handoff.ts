import type { ArtifactRef } from "@shiguang/shared";

export type HandoffItemKind = "moment" | "thread" | "artifact";

export type PendingHandoffItem =
  | { id: string; kind: "moment" | "thread"; preview: string }
  | { id: string; kind: "artifact"; preview: string; version: number };

export type PendingHandoffRejectionReason = "capacity_full";

export interface PendingHandoffEnqueueResult {
  next: PendingHandoffItem[];
  added: PendingHandoffItem[];
  duplicates: PendingHandoffItem[];
  rejected: PendingHandoffItem[];
  reason: PendingHandoffRejectionReason | null;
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
    item.kind === "artifact" &&
    (typeof item.version !== "number" || !Number.isSafeInteger(item.version) || item.version < 1)
  )
    return false;
  if (item.kind !== "artifact" && item.version !== undefined) return false;
  return true;
};

const normalizeItem = (item: PendingHandoffItem): PendingHandoffItem =>
  item.kind === "artifact"
    ? { id: item.id, kind: item.kind, preview: item.preview, version: item.version }
    : { id: item.id, kind: item.kind, preview: item.preview };

const dedupeItems = (items: readonly PendingHandoffItem[]): PendingHandoffItem[] => {
  const seen = new Set<string>();
  const result: PendingHandoffItem[] = [];
  for (const raw of items) {
    const item = normalizeItem(raw);
    const key = handoffItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
};

export const handoffItemKey = (item: PendingHandoffItem): string =>
  item.kind === "artifact" ? `${item.kind}:${item.id}:${item.version}` : `${item.kind}:${item.id}`;

export const artifactRefsFromHandoff = (items: readonly PendingHandoffItem[]): ArtifactRef[] => {
  const seen = new Set<string>();
  const refs: ArtifactRef[] = [];
  for (const item of items) {
    if (item.kind !== "artifact") continue;
    const key = `${item.id}:${item.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ artifact_id: item.id, version: item.version });
  }
  return refs;
};

export const readPendingHandoff = (): PendingHandoffItem[] => {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return dedupeItems(parsed.filter(isHandoffItem)).slice(0, MAX_ITEMS);
  } catch {
    return [];
  }
};

export const writePendingHandoff = (items: PendingHandoffItem[]): void => {
  const normalized = dedupeItems(items);
  if (items.length === 0) {
    sessionStorage.removeItem(STORAGE_KEY);
    notifyHandoff();
    return;
  }
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(normalized.slice(0, MAX_ITEMS)));
  notifyHandoff();
};

export const clearPendingHandoff = (): void => {
  sessionStorage.removeItem(STORAGE_KEY);
  notifyHandoff();
};

// 单一事实源：仅保留总容量 MAX_ITEMS(20)；暂不在前端拦截第 11 条线索
//（待 HD-01 决定是否对齐服务端 chatSendSchema.handoff_thread_ids.max(10)）。
export const planPendingHandoff = (
  current: readonly PendingHandoffItem[],
  incoming: readonly PendingHandoffItem[],
): PendingHandoffEnqueueResult => {
  const next = dedupeItems(current.filter(isHandoffItem)).slice(0, MAX_ITEMS);
  const seen = new Set(next.map(handoffItemKey));
  const added: PendingHandoffItem[] = [];
  const duplicates: PendingHandoffItem[] = [];
  const rejected: PendingHandoffItem[] = [];

  for (const raw of incoming) {
    if (!isHandoffItem(raw)) continue;
    const item = normalizeItem(raw);
    const key = handoffItemKey(item);
    if (seen.has(key)) {
      duplicates.push(item);
      continue;
    }
    // 同步记入 seen，确保同批重复且已满额的项仍归入 duplicates 而非重复计入 rejected。
    seen.add(key);
    if (next.length >= MAX_ITEMS) {
      rejected.push(item);
      continue;
    }
    next.push(item);
    added.push(item);
  }

  return {
    next,
    added,
    duplicates,
    rejected,
    reason: rejected.length > 0 ? "capacity_full" : null,
  };
};

// 仅在有新增项时写入 sessionStorage 并广播订阅，避免无变化时触发多余写入或聚焦。
export const enqueuePendingHandoff = (
  incoming: readonly PendingHandoffItem[],
): PendingHandoffEnqueueResult => {
  const result = planPendingHandoff(readPendingHandoff(), incoming);
  if (result.added.length > 0) {
    writePendingHandoff(result.next);
  }
  return result;
};

export const mergePendingHandoff = (
  current: PendingHandoffItem[],
  next: PendingHandoffItem[],
): PendingHandoffItem[] => planPendingHandoff(current, next).next;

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
