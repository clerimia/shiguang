import { momentsApi } from "@/features/moments";
import type { MomentAttachmentKind, Tag, ThreadSummary } from "@shiguang/shared/moments";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  buildDateRange,
  buildListMomentsParams,
  buildStreamFeedQueryKey,
  type ActivePill,
} from "./model/stream-query";
import { queryKeys } from "@/lib/query-keys";

export function useStreamFeed(
  pill: ActivePill,
  deferredSearch: string,
  selectedDate: string | null,
  kindFilter: MomentAttachmentKind | "all",
) {
  const dateRange = useMemo(() => buildDateRange(selectedDate), [selectedDate]);

  const tagsQuery = useQuery({
    queryKey: queryKeys.streamTags,
    queryFn: () => momentsApi.listTags(),
  });
  const threadsQuery = useQuery({
    queryKey: queryKeys.streamThreads,
    queryFn: () => momentsApi.listThreads(),
  });

  const tags = useMemo<Tag[]>(() => tagsQuery.data?.items ?? [], [tagsQuery.data]);
  const threads = useMemo<ThreadSummary[]>(
    () => threadsQuery.data?.items ?? [],
    [threadsQuery.data],
  );

  const activeTag = pill.kind === "tag" ? pill.name : undefined;
  const pinnedOnly = pill.kind === "pinned" ? true : undefined;

  const queryFilters = useMemo(
    () => ({
      search: deferredSearch,
      selectedDate,
      kindFilter,
      activeTag,
      pinnedOnly,
    }),
    [deferredSearch, selectedDate, kindFilter, activeTag, pinnedOnly],
  );

  const feedQueryKey = useMemo(() => buildStreamFeedQueryKey(queryFilters), [queryFilters]);

  const feed = useInfiniteQuery({
    queryKey: feedQueryKey,
    enabled: pill.kind !== "threads",
    queryFn: ({ pageParam }) =>
      momentsApi.listMoments(buildListMomentsParams(queryFilters, dateRange, pageParam)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const serverEntries = useMemo(
    () => feed.data?.pages.flatMap((page) => page.items) ?? [],
    [feed.data],
  );
  return { tags, threads, threadsLoading: threadsQuery.isPending, activeTag, feed, serverEntries };
}
export function useLinkedMoment(momentId?: string) {
  // 来源深链直达单条记录本身，不依赖当前已加载的时间轴页。
  const linkedMoment = useQuery({
    queryKey: queryKeys.streamMoment(momentId),
    queryFn: () => momentsApi.getMoment(momentId!),
    enabled: Boolean(momentId),
    retry: false,
  });
  return linkedMoment;
}
