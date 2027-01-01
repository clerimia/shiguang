import type { Moment, MomentAttachmentKind, ThreadSummary } from "@shiguang/shared/moments";
import { extractDomain, normalizeTagName } from "../stream-helpers";
import { dayKey } from "../utils";
import type { PendingMoment } from "./offline-db";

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
