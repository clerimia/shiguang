import type { Moment, MomentAttachmentKind, Tag, ThreadSummary } from "@shiguang/shared/moments";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useDeferredValue, useEffect, useMemo, useState, type DragEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { StreamSelection } from "@/components/StreamSelection";
import { StreamHeader } from "@/components/stream/StreamHeader";
import {
  StreamOverlays,
  type NewMomentSeed,
  type StreamShareTarget,
} from "@/components/stream/StreamOverlays";
import { StreamSelectionBar } from "@/components/stream/StreamSelectionBar";
import { StreamTimeline } from "@/components/stream/StreamTimeline";
import { useToast } from "@/components/toast";
import { api } from "@/lib/api";
import {
  planPendingHandoff,
  readPendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "@/lib/handoff";
import {
  filterAndProjectOfflineEntries,
  mergeTimelineEntries,
  momentStreamStore,
  type PendingMoment,
} from "@/lib/moment-stream-store";
import {
  buildBatchMomentHandoffItems,
  buildDateRange,
  buildListMomentsParams,
  buildMomentHandoffItem,
  buildStreamFeedQueryKey,
  buildThreadHandoffItem,
  computeNextSeenDates,
  hasAnyStreamFilterOrSearch,
  type ActivePill,
} from "@/lib/moment-stream/stream-query";
import { invalidateStreamQueries, queryKeys } from "@/lib/query-keys";
import { DESKTOP_MEDIA_QUERY } from "@/lib/shell-actions";
import { groupByHappenedDay } from "@/lib/stream-helpers";

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
};

export const MomentStreamPage = () => {
  const { threadId: activeThreadId, momentId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [pill, setPill] = useState<ActivePill>({ kind: "all" });
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search.trim());
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<MomentAttachmentKind | "all">("all");
  const [tagManageOpen, setTagManageOpen] = useState(false);
  const [seenDates, setSeenDates] = useState<Set<string>>(() => new Set());

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [newSheetOpen, setNewSheetOpen] = useState(false);
  const [newSheetSeed, setNewSheetSeed] = useState<NewMomentSeed>({});
  const [detailEntry, setDetailEntry] = useState<Moment | null>(null);
  const [shareTarget, setShareTarget] = useState<StreamShareTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Moment | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const [offlineItems, setOfflineItems] = useState<PendingMoment[]>([]);

  const dateRange = useMemo(() => buildDateRange(selectedDate), [selectedDate]);

  const tagsQuery = useQuery({
    queryKey: queryKeys.streamTags,
    queryFn: () => api.listTags(),
  });
  const threadsQuery = useQuery({
    queryKey: queryKeys.streamThreads,
    queryFn: () => api.listThreads(),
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
      api.listMoments(buildListMomentsParams(queryFilters, dateRange, pageParam)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const serverEntries = useMemo(
    () => feed.data?.pages.flatMap((page) => page.items) ?? [],
    [feed.data],
  );

  // 挂载及联网恢复时同步 IndexedDB 离线队列并补传。
  const reloadOffline = useCallback(async () => {
    const items = await momentStreamStore.listPending();
    setOfflineItems(items);
  }, []);

  const triggerFlush = useCallback(async () => {
    const result = await momentStreamStore.flush((input) => api.createMoment(input));
    await reloadOffline();
    if (result.flushed > 0) {
      await invalidateStreamQueries(queryClient);
      toast(`已同步 ${result.flushed} 条离线记录`, "success");
    }
  }, [queryClient, reloadOffline, toast]);

  useEffect(() => {
    void reloadOffline();
    void triggerFlush();
    const unsub = momentStreamStore.subscribe(() => {
      void reloadOffline();
    });
    const onOnline = () => {
      void triggerFlush();
    };
    window.addEventListener("online", onOnline);
    return () => {
      unsub();
      window.removeEventListener("online", onOnline);
    };
  }, [reloadOffline, triggerFlush]);

  // Android PWA Share Target 交接（/stream?shared=1）
  useEffect(() => {
    if (searchParams.get("shared") !== "1") return;
    let cancelled = false;
    void momentStreamStore.consumeSharedPayload().then((payload) => {
      if (cancelled) return;
      const next = new URLSearchParams(searchParams);
      next.delete("shared");
      setSearchParams(next, { replace: true });
      if (!payload) return;
      setNewSheetSeed({
        content: payload.text || undefined,
        links: payload.url ? [{ url: payload.url }] : undefined,
        files: payload.files.length > 0 ? payload.files : undefined,
      });
      setNewSheetOpen(true);
    });
    return () => {
      cancelled = true;
    };
  }, [searchParams, setSearchParams]);

  // 来源深链直达单条记录本身，不依赖当前已加载的时间轴页。
  const linkedMoment = useQuery({
    queryKey: ["stream", "moment", momentId],
    queryFn: () => api.getMoment(momentId!),
    enabled: Boolean(momentId),
    retry: false,
  });
  useEffect(() => {
    if (momentId && linkedMoment.isError) {
      toast("无法打开这条记录", "error");
      navigate("/stream", { replace: true });
    }
  }, [momentId, linkedMoment.isError, navigate, toast]);

  // 快捷键 N 打开「记下一刻」面板。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() !== "n") return;
      if (isTypingTarget(event.target)) return;
      if (newSheetOpen || detailEntry !== null || tagManageOpen || deleteTarget !== null) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      setNewSheetSeed({});
      setNewSheetOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [newSheetOpen, detailEntry, tagManageOpen, deleteTarget]);

  // 粘贴图片直接打开「记下一刻」并带上文件。
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isTypingTarget(event.target) || newSheetOpen) return;
      const files = Array.from(event.clipboardData?.files ?? []).filter((file) =>
        file.type.startsWith("image/"),
      );
      if (files.length === 0) return;
      event.preventDefault();
      setNewSheetSeed({ files });
      setNewSheetOpen(true);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [newSheetOpen]);

  const visibleOfflineEntries = useMemo(
    () =>
      filterAndProjectOfflineEntries(offlineItems, serverEntries, threads, {
        pillKind: pill.kind,
        activeTag,
        kindFilter,
        selectedDate,
        search: deferredSearch,
      }),
    [
      offlineItems,
      serverEntries,
      threads,
      pill.kind,
      activeTag,
      kindFilter,
      selectedDate,
      deferredSearch,
    ],
  );

  const offlineMap = useMemo(() => {
    const map = new Map<string, PendingMoment>();
    for (const pair of visibleOfflineEntries) {
      map.set(pair.entry.id, pair.item);
    }
    return map;
  }, [visibleOfflineEntries]);

  const orderedEntries = useMemo(
    () => mergeTimelineEntries(visibleOfflineEntries, serverEntries),
    [visibleOfflineEntries, serverEntries],
  );

  const selectableIds = useMemo(() => serverEntries.map((entry) => entry.id), [serverEntries]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const groups = useMemo(() => groupByHappenedDay(orderedEntries), [orderedEntries]);

  const hasAnyFilter = hasAnyStreamFilterOrSearch({
    search: deferredSearch,
    selectedDate,
    kindFilter,
    pillKind: pill.kind,
  });

  useEffect(() => {
    setSeenDates((current) => computeNextSeenDates(current, orderedEntries, !hasAnyFilter));
  }, [orderedEntries, hasAnyFilter]);

  useEffect(() => {
    setSelectedIds([]);
  }, [deferredSearch, selectedDate, kindFilter, pill]);

  useEffect(() => {
    const available = new Set(selectableIds);
    setSelectedIds((current) => {
      const next = current.filter((id) => available.has(id));
      return next.length === current.length ? current : next;
    });
  }, [selectableIds]);

  const queueHandoff = (items: PendingHandoffItem[]) => {
    // 保持 HD-01 待决策现状：直接使用 planPendingHandoff().next（满 20 静默截断、无错误提示、清空多选、移动端跳 /chat）。
    const planned = planPendingHandoff(readPendingHandoff(), items);
    writePendingHandoff(planned.next);
    setSelectedIds([]);
    if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) {
      navigate("/chat");
    }
  };

  const togglePin = useMutation({
    mutationFn: (entry: Moment) => api.updateMoment(entry.id, { pinned: !entry.pinned }),
    onSuccess: async (updated) => {
      await invalidateStreamQueries(queryClient);
      toast(updated.pinned ? "已置顶" : "已取消置顶", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "操作失败", "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteMoment(id),
    onSuccess: async (_data, id) => {
      setDeleteTarget(null);
      setSelectedIds((current) => current.filter((item) => item !== id));
      await invalidateStreamQueries(queryClient);
      toast("已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  const openNewMoment = (threadId?: string, files?: File[]) => {
    setNewSheetSeed({ threadId, files });
    setNewSheetOpen(true);
  };

  const openThread = (id: string) => {
    navigate(`/stream/threads/${encodeURIComponent(id)}`);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setDraggingOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDraggingOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    setDraggingOver(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    openNewMoment(undefined, files);
  };

  return (
    <StreamSelection
      value={selectedIds}
      items={selectableIds}
      onValueChange={(next) => setSelectedIds(next)}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative flex h-full min-h-0 flex-col"
    >
      {draggingOver && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-3xl border-2 border-dashed border-brand bg-brand-soft/60 text-sm font-medium text-info backdrop-blur-sm"
        >
          松开以添加附件
        </div>
      )}

      <StreamHeader
        search={search}
        onSearchChange={setSearch}
        isFetching={feed.isFetching}
        pill={pill}
        onPillChange={setPill}
        selectedDate={selectedDate}
        onSelectedDateChange={setSelectedDate}
        kindFilter={kindFilter}
        onKindFilterChange={setKindFilter}
        seenDates={seenDates}
        tags={tags}
        onOpenTagManage={() => setTagManageOpen(true)}
      />

      <StreamTimeline
        pill={pill}
        threads={threads}
        deferredSearch={deferredSearch}
        threadsLoading={threadsQuery.isPending}
        onOpenThread={openThread}
        feedPending={feed.isPending}
        feedHasNextPage={feed.hasNextPage}
        feedFetchingNextPage={feed.isFetchingNextPage}
        onFetchNextPage={() => void feed.fetchNextPage()}
        orderedEntryCount={orderedEntries.length}
        hasAnyFilter={hasAnyFilter}
        groups={groups}
        offlineMap={offlineMap}
        selectedSet={selectedSet}
        onOpenDetail={setDetailEntry}
        onTagClick={(name) => setPill({ kind: "tag", name })}
        onHandoff={(target) => queueHandoff([buildMomentHandoffItem(target)])}
        onShare={(target) => setShareTarget({ entry: target })}
        onTogglePin={(target) => togglePin.mutate(target)}
        onRequestSelect={(id) =>
          setSelectedIds((current) => (current.includes(id) ? current : [...current, id]))
        }
        onDelete={setDeleteTarget}
        onRetryOffline={() => void triggerFlush()}
        onDiscardOffline={(clientEventId) => void momentStreamStore.removePending(clientEventId)}
      />

      <StreamSelectionBar
        selectedCount={selectedIds.length}
        onBatchHandoff={() =>
          queueHandoff(buildBatchMomentHandoffItems(serverEntries, selectedSet))
        }
        onOpenNewMoment={() => openNewMoment()}
      />

      <StreamOverlays
        tags={tags}
        threads={threads}
        newSheetOpen={newSheetOpen}
        newSheetSeed={newSheetSeed}
        onCloseNewSheet={() => {
          setNewSheetOpen(false);
          setNewSheetSeed({});
        }}
        onQueuedOffline={() => void reloadOffline()}
        detailEntry={momentId ? (linkedMoment.data ?? null) : detailEntry}
        onCloseDetail={() => {
          setDetailEntry(null);
          if (momentId) navigate("/stream", { replace: true });
        }}
        onHandoffMoment={(entry) => queueHandoff([buildMomentHandoffItem(entry)])}
        onShareMoment={(entry) => setShareTarget({ entry })}
        onOpenThread={openThread}
        onMomentDeleted={(id) => setSelectedIds((current) => current.filter((item) => item !== id))}
        activeThreadId={activeThreadId}
        onCloseThread={() => navigate("/stream")}
        onAppendToThread={(id) => openNewMoment(id)}
        onHandoffThread={(id, title) => queueHandoff([buildThreadHandoffItem(id, title)])}
        onShareThread={(detail) => setShareTarget({ thread: detail })}
        onOpenMomentFromThread={setDetailEntry}
        shareTarget={shareTarget}
        onCloseShare={() => setShareTarget(null)}
        tagManageOpen={tagManageOpen}
        onCloseTagManage={() => setTagManageOpen(false)}
        onTagDeleted={(name) => {
          if (pill.kind === "tag" && pill.name === name) setPill({ kind: "all" });
        }}
        onTagRenamed={(from, to) => {
          if (pill.kind === "tag" && pill.name === from) setPill({ kind: "tag", name: to });
        }}
        deleteTarget={deleteTarget}
        deletePending={remove.isPending}
        onCloseDelete={() => setDeleteTarget(null)}
        onConfirmDelete={() => {
          if (deleteTarget) remove.mutate(deleteTarget.id);
        }}
      />
    </StreamSelection>
  );
};
