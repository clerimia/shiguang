import type { Moment, MomentAttachmentKind } from "@shiguang/shared/moments";
import type { PendingHandoffItem } from "@/features/chat/handoff";
import { entryPreviewText } from "@/lib/stream-helpers";
import { dayKey, firstLine } from "@/lib/utils";

export type ActivePill =
  { kind: "all" } | { kind: "pinned" } | { kind: "threads" } | { kind: "tag"; name: string };

export const KIND_OPTIONS: Array<{ value: MomentAttachmentKind | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "image", label: "图片" },
  { value: "audio", label: "语音" },
  { value: "file", label: "文件" },
  { value: "link", label: "链接" },
];

export const KIND_LABEL: Record<MomentAttachmentKind, string> = {
  image: "图片",
  audio: "语音",
  file: "文件",
  link: "链接",
};

export interface StreamQueryFilters {
  search: string;
  selectedDate: string | null;
  kindFilter: MomentAttachmentKind | "all";
  activeTag?: string;
  pinnedOnly?: boolean;
}

export const buildDateRange = (
  selectedDate: string | null,
): { from: string; to: string } | null => {
  if (!selectedDate) return null;
  const [year, month, day] = selectedDate.split("-").map(Number);
  if (!year || !month || !day) return null;
  return {
    from: new Date(year, month - 1, day, 0, 0, 0, 0).toISOString(),
    to: new Date(year, month - 1, day + 1, 0, 0, 0, 0).toISOString(),
  };
};

export const buildStreamFeedQueryKey = (filters: StreamQueryFilters) =>
  [
    "stream",
    filters.search,
    filters.selectedDate,
    filters.kindFilter,
    filters.activeTag ?? "",
    Boolean(filters.pinnedOnly),
  ] as const;

export const buildListMomentsParams = (
  filters: StreamQueryFilters,
  dateRange: { from: string; to: string } | null,
  pageParam?: string,
) => ({
  ...(filters.search ? { q: filters.search } : {}),
  ...(filters.activeTag ? { tag: filters.activeTag } : {}),
  ...(filters.pinnedOnly ? { pinned: true } : {}),
  ...(filters.kindFilter !== "all" ? { kind: filters.kindFilter } : {}),
  ...(dateRange ?? {}),
  ...(pageParam ? { cursor: pageParam } : {}),
  limit: 30,
});

export const hasActiveStreamFilters = (
  selectedDate: string | null,
  kindFilter: MomentAttachmentKind | "all",
): boolean => Boolean(selectedDate || kindFilter !== "all");

export const hasAnyStreamFilterOrSearch = (params: {
  search: string;
  selectedDate: string | null;
  kindFilter: MomentAttachmentKind | "all";
  pillKind: ActivePill["kind"];
}): boolean =>
  Boolean(
    params.search ||
    params.selectedDate ||
    params.kindFilter !== "all" ||
    params.pillKind !== "all",
  );

export const computeNextSeenDates = (
  current: Set<string>,
  entries: ReadonlyArray<{ happened_at: string }>,
  isUnfiltered: boolean,
): Set<string> => {
  const nextDates = entries.map((entry) => dayKey(entry.happened_at));
  if (isUnfiltered) {
    if (nextDates.length === current.size && nextDates.every((date) => current.has(date))) {
      return current;
    }
    return new Set(nextDates);
  }
  if (nextDates.every((date) => current.has(date))) return current;
  const next = new Set(current);
  for (const date of nextDates) next.add(date);
  return next;
};

export const buildMomentHandoffItem = (entry: Moment): PendingHandoffItem => ({
  id: entry.id,
  kind: "moment",
  preview: firstLine(entryPreviewText(entry), 90),
});

export const buildThreadHandoffItem = (id: string, title: string): PendingHandoffItem => ({
  id,
  kind: "thread",
  preview: firstLine(title, 90),
});

export const buildBatchMomentHandoffItems = (
  serverEntries: readonly Moment[],
  selectedSet: ReadonlySet<string>,
): PendingHandoffItem[] =>
  serverEntries.filter((entry) => selectedSet.has(entry.id)).map(buildMomentHandoffItem);
