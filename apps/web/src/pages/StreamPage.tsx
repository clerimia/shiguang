import type {
  StreamAttachmentKind,
  StreamEntry,
  StreamTag,
  StreamThreadDetail,
  StreamThreadSummary,
} from "@shiguang/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, Plus, Search, SlidersHorizontal, Sparkles, Tag, X } from "lucide-react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  StreamSelection,
  StreamSelectionClear,
  StreamSelectionSelectAll,
  StreamSelectionToolbar,
} from "@/components/StreamSelection";
import { DateJumpRail } from "@/components/stream/DateJumpRail";
import { MomentCard } from "@/components/stream/MomentCard";
import { MomentDetailSheet } from "@/components/stream/MomentDetailSheet";
import { NewMomentSheet } from "@/components/stream/NewMomentSheet";
import { ShareMomentModal } from "@/components/stream/ShareMomentModal";
import { TagManageDialog } from "@/components/stream/TagManageDialog";
import { ThreadDrawer } from "@/components/stream/ThreadDrawer";
import { ThreadsListView } from "@/components/stream/ThreadsListView";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "@/lib/api";
import {
  mergePendingHandoff,
  readPendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "@/lib/handoff";
import { consumeSharedPayload } from "@/lib/share-target";
import { DESKTOP_MEDIA_QUERY } from "@/lib/shell-actions";
import {
  dayHeaderWithDate,
  entryPreviewText,
  groupByHappenedDay,
  normalizeTagName,
} from "@/lib/stream-helpers";
import {
  flushOfflineCaptures,
  listOfflineCaptures,
  removeOfflineCapture,
  subscribeOfflineCaptures,
  type OfflineStreamCapture,
} from "@/lib/stream-offline";
import { cn, dayKey, firstLine } from "@/lib/utils";

type ActivePill =
  { kind: "all" } | { kind: "pinned" } | { kind: "threads" } | { kind: "tag"; name: string };

const KIND_OPTIONS: Array<{ value: StreamAttachmentKind | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "image", label: "图片" },
  { value: "audio", label: "语音" },
  { value: "file", label: "文件" },
  { value: "link", label: "链接" },
];

const KIND_LABEL: Record<StreamAttachmentKind, string> = {
  image: "图片",
  audio: "语音",
  file: "文件",
  link: "链接",
};

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
};

const offlineToEntry = (
  item: OfflineStreamCapture,
  threads: StreamThreadSummary[],
): StreamEntry => {
  const matchedThread = item.thread_id
    ? threads.find((thread) => thread.id === item.thread_id)
    : undefined;
  return {
    id: `offline_${item.client_event_id}`,
    root_id: null,
    content: item.content,
    image_url: null,
    reply_count: 0,
    thread_id: item.thread_id ?? null,
    thread_title: matchedThread?.title ?? item.thread_title ?? null,
    thread_entry_count: matchedThread?.entry_count ?? 0,
    attachments: item.links.map((link, idx) => ({
      id: `offline_link_${item.client_event_id}_${idx}`,
      kind: "link" as const,
      url: link.url,
      filename: null,
      mime_type: null,
      size_bytes: null,
      duration_ms: null,
      width: null,
      height: null,
      title: link.title ?? null,
      domain: (() => {
        try {
          return new URL(link.url).hostname.replace(/^www\./, "");
        } catch {
          return link.url;
        }
      })(),
    })),
    tags: item.tags,
    pinned: item.pinned,
    happened_at: item.happened_at,
    client_event_id: item.client_event_id,
    created_at: item.created_at,
    updated_at: item.created_at,
  };
};

export const StreamPage = () => {
  const { threadId: routeThreadId, rootId: routeRootId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const scrollRef = useRef<HTMLDivElement>(null);

  const [pill, setPill] = useState<ActivePill>({ kind: "all" });
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search.trim());
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<StreamAttachmentKind | "all">("all");
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [tagManageOpen, setTagManageOpen] = useState(false);
  const [seenDates, setSeenDates] = useState<Set<string>>(() => new Set());

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [newSheetOpen, setNewSheetOpen] = useState(false);
  const [newSheetThreadId, setNewSheetThreadId] = useState<string | undefined>(undefined);
  const [newSheetFiles, setNewSheetFiles] = useState<File[] | undefined>(undefined);
  const [newSheetContent, setNewSheetContent] = useState<string | undefined>(undefined);
  const [newSheetLinks, setNewSheetLinks] = useState<
    Array<{ url: string; title?: string }> | undefined
  >(undefined);
  const [detailEntry, setDetailEntry] = useState<StreamEntry | null>(null);
  const [shareTarget, setShareTarget] = useState<{
    entry?: StreamEntry | null;
    thread?: StreamThreadDetail | null;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StreamEntry | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);

  const [offlineItems, setOfflineItems] = useState<OfflineStreamCapture[]>([]);
  const [legacyThreadId, setLegacyThreadId] = useState<string | null>(null);

  const dateRange = useMemo(() => {
    if (!selectedDate) return null;
    const [year, month, day] = selectedDate.split("-").map(Number);
    if (!year || !month || !day) return null;
    return {
      from: new Date(year, month - 1, day, 0, 0, 0, 0).toISOString(),
      to: new Date(year, month - 1, day + 1, 0, 0, 0, 0).toISOString(),
    };
  }, [selectedDate]);

  const tagsQuery = useQuery({
    queryKey: ["stream-tags"],
    queryFn: () => api.listStreamTags(),
  });
  const threadsQuery = useQuery({
    queryKey: ["stream-threads"],
    queryFn: () => api.listStreamThreads(),
  });

  const tags = useMemo<StreamTag[]>(() => tagsQuery.data?.items ?? [], [tagsQuery.data]);
  const threads = useMemo<StreamThreadSummary[]>(
    () => threadsQuery.data?.items ?? [],
    [threadsQuery.data],
  );

  const activeTag = pill.kind === "tag" ? pill.name : undefined;
  const pinnedOnly = pill.kind === "pinned" ? true : undefined;

  const feedQueryKey = useMemo(
    () =>
      [
        "stream",
        deferredSearch,
        selectedDate,
        kindFilter,
        activeTag ?? "",
        Boolean(pinnedOnly),
      ] as const,
    [deferredSearch, selectedDate, kindFilter, activeTag, pinnedOnly],
  );

  const feed = useInfiniteQuery({
    queryKey: feedQueryKey,
    enabled: pill.kind !== "threads",
    queryFn: ({ pageParam }) =>
      api.listStream({
        ...(deferredSearch ? { q: deferredSearch } : {}),
        ...(activeTag ? { tag: activeTag } : {}),
        ...(pinnedOnly ? { pinned: true } : {}),
        ...(kindFilter !== "all" ? { kind: kindFilter } : {}),
        ...(dateRange ?? {}),
        ...(pageParam ? { cursor: pageParam } : {}),
        limit: 30,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const serverEntries = useMemo(
    () => feed.data?.pages.flatMap((page) => page.items) ?? [],
    [feed.data],
  );

  // Sync offline captures from IndexedDB and flush on mount / online event
  const reloadOffline = useCallback(async () => {
    const items = await listOfflineCaptures();
    setOfflineItems(items);
  }, []);

  const triggerFlush = useCallback(async () => {
    const result = await flushOfflineCaptures((input) => api.createStreamEntry(input));
    await reloadOffline();
    if (result.flushed > 0) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-threads"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-tags"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      toast(`已同步 ${result.flushed} 条离线记录`, "success");
    }
  }, [queryClient, reloadOffline, toast]);

  useEffect(() => {
    void reloadOffline();
    void triggerFlush();
    const unsub = subscribeOfflineCaptures(() => {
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

  // Android PWA Share Target handoff (/stream?shared=1)
  useEffect(() => {
    if (searchParams.get("shared") !== "1") return;
    let cancelled = false;
    void consumeSharedPayload().then((payload) => {
      if (cancelled) return;
      const next = new URLSearchParams(searchParams);
      next.delete("shared");
      setSearchParams(next, { replace: true });
      if (!payload) return;
      setNewSheetThreadId(undefined);
      setNewSheetContent(payload.text || undefined);
      setNewSheetLinks(payload.url ? [{ url: payload.url }] : undefined);
      setNewSheetFiles(payload.files.length > 0 ? payload.files : undefined);
      setNewSheetOpen(true);
    });
    return () => {
      cancelled = true;
    };
  }, [searchParams, setSearchParams]);

  // Legacy /stream/:rootId compatibility
  useEffect(() => {
    if (!routeRootId) {
      setLegacyThreadId(null);
      return;
    }
    let cancelled = false;
    const existing = serverEntries.find((entry) => entry.id === routeRootId);
    if (existing) {
      if (existing.thread_id) setLegacyThreadId(existing.thread_id);
      else setDetailEntry(existing);
      return;
    }
    void api
      .getStreamEntry(routeRootId)
      .then((entry) => {
        if (cancelled) return;
        if (entry.thread_id) setLegacyThreadId(entry.thread_id);
        else setDetailEntry(entry);
      })
      .catch(() => {
        if (!cancelled) setLegacyThreadId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [routeRootId, serverEntries]);

  // Keyboard shortcut: N opens New Moment sheet
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() !== "n") return;
      if (isTypingTarget(event.target)) return;
      if (newSheetOpen || detailEntry !== null || tagManageOpen || deleteTarget !== null) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      setNewSheetThreadId(undefined);
      setNewSheetFiles(undefined);
      setNewSheetOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [newSheetOpen, detailEntry, tagManageOpen, deleteTarget]);

  // Paste image opens New Moment sheet with file attached
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isTypingTarget(event.target) || newSheetOpen) return;
      const files = Array.from(event.clipboardData?.files ?? []).filter((file) =>
        file.type.startsWith("image/"),
      );
      if (files.length === 0) return;
      event.preventDefault();
      setNewSheetThreadId(undefined);
      setNewSheetFiles(files);
      setNewSheetOpen(true);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [newSheetOpen]);

  // Merge offline pending items matching active filters
  const visibleOfflineEntries = useMemo(() => {
    const serverClientIds = new Set(
      serverEntries.map((entry) => entry.client_event_id).filter(Boolean),
    );
    return offlineItems
      .filter((item) => !serverClientIds.has(item.client_event_id))
      .filter((item) => {
        if (pill.kind === "pinned" && !item.pinned) return false;
        if (pill.kind === "tag" && !item.tags.map(normalizeTagName).includes(pill.name)) {
          return false;
        }
        if (kindFilter === "image" || kindFilter === "audio" || kindFilter === "file") return false;
        if (kindFilter === "link" && item.links.length === 0) return false;
        if (selectedDate && dayKey(item.happened_at) !== selectedDate) return false;
        if (deferredSearch) {
          const q = deferredSearch.toLowerCase();
          const hit =
            item.content.toLowerCase().includes(q) ||
            item.tags.some((t) => t.toLowerCase().includes(q)) ||
            item.links.some(
              (l) =>
                l.url.toLowerCase().includes(q) || (l.title?.toLowerCase().includes(q) ?? false),
            );
          if (!hit) return false;
        }
        return true;
      })
      .map((item) => ({ item, entry: offlineToEntry(item, threads) }));
  }, [offlineItems, serverEntries, pill, kindFilter, selectedDate, deferredSearch, threads]);

  const offlineMap = useMemo(() => {
    const map = new Map<string, OfflineStreamCapture>();
    for (const pair of visibleOfflineEntries) {
      map.set(pair.entry.id, pair.item);
    }
    return map;
  }, [visibleOfflineEntries]);

  const orderedEntries = useMemo(() => {
    const combined = [...visibleOfflineEntries.map((pair) => pair.entry), ...serverEntries];
    return combined.sort((a, b) => Date.parse(b.happened_at) - Date.parse(a.happened_at));
  }, [visibleOfflineEntries, serverEntries]);

  const selectableIds = useMemo(() => serverEntries.map((entry) => entry.id), [serverEntries]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const groups = useMemo(() => groupByHappenedDay(orderedEntries), [orderedEntries]);

  useEffect(() => {
    const nextDates = orderedEntries.map((entry) => dayKey(entry.happened_at));
    setSeenDates((current) => {
      if (!deferredSearch && !selectedDate && pill.kind === "all" && kindFilter === "all") {
        if (nextDates.length === current.size && nextDates.every((date) => current.has(date))) {
          return current;
        }
        return new Set(nextDates);
      }
      if (nextDates.every((date) => current.has(date))) return current;
      const next = new Set(current);
      for (const date of nextDates) next.add(date);
      return next;
    });
  }, [orderedEntries, deferredSearch, selectedDate, pill.kind, kindFilter]);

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
    writePendingHandoff(mergePendingHandoff(readPendingHandoff(), items));
    setSelectedIds([]);
    if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) {
      navigate("/chat");
    }
  };

  const togglePin = useMutation({
    mutationFn: (entry: StreamEntry) => api.updateStreamEntry(entry.id, { pinned: !entry.pinned }),
    onSuccess: async (updated) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      toast(updated.pinned ? "已置顶" : "已取消置顶", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "操作失败", "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteStreamEntry(id),
    onSuccess: async (_data, id) => {
      setDeleteTarget(null);
      setSelectedIds((current) => current.filter((item) => item !== id));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-threads"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-tags"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      toast("已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  const openNewMoment = (threadId?: string, files?: File[]) => {
    setNewSheetThreadId(threadId);
    setNewSheetFiles(files);
    setNewSheetContent(undefined);
    setNewSheetLinks(undefined);
    setNewSheetOpen(true);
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

  const activeThreadId = routeThreadId ?? legacyThreadId ?? null;
  const hasFilters = Boolean(selectedDate || kindFilter !== "all");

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

      {/* Two-row clean Chrono header */}
      <header className="relative z-20 shrink-0 px-3 pt-2.5 pb-2 sm:px-4">
        <div className="single-col space-y-2.5">
          {/* Row 1: glass search pill + calendar + filter */}
          <div className="flex items-center gap-2">
            <div className="glass-panel-strong flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full px-3.5">
              <Search size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                value={search}
                placeholder="搜索拾光…"
                aria-label="搜索拾光"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-heading outline-none placeholder:text-muted-foreground/75"
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setSearch("");
                }}
              />
              {feed.isFetching && pill.kind !== "threads" && (
                <Spinner className="size-3.5 shrink-0 text-muted-foreground/60" />
              )}
              {search && (
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setSearch("")}
                  className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-label="按日期筛选"
                    className={cn(
                      "glass-panel-strong flex size-10 shrink-0 items-center justify-center rounded-full text-heading transition-colors hover:bg-white",
                      (calendarOpen || Boolean(selectedDate)) && "text-brand",
                    )}
                  >
                    <CalendarDays size={16} />
                  </button>
                }
              />
              <PopoverContent align="end" sideOffset={8} className="w-[268px] p-3">
                <Calendar
                  mode="single"
                  deselectable
                  value={selectedDate}
                  markedDates={seenDates}
                  onValueChange={(next) => {
                    setSelectedDate(typeof next === "string" ? next : null);
                    if (pill.kind === "threads") setPill({ kind: "all" });
                    setCalendarOpen(false);
                  }}
                />
                <div className="mt-1 flex items-center justify-between border-t border-border pt-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setSelectedDate(dayKey(new Date().toISOString()));
                      if (pill.kind === "threads") setPill({ kind: "all" });
                      setCalendarOpen(false);
                    }}
                  >
                    今天
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={!selectedDate}
                    onClick={() => {
                      setSelectedDate(null);
                      setCalendarOpen(false);
                    }}
                  >
                    清除
                  </Button>
                </div>
              </PopoverContent>
            </Popover>

            <Popover open={filterOpen} onOpenChange={setFilterOpen}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-label="筛选"
                    className={cn(
                      "glass-panel-strong flex size-10 shrink-0 items-center justify-center rounded-full text-heading transition-colors hover:bg-white",
                      (filterOpen || kindFilter !== "all") && "text-brand",
                    )}
                  >
                    <SlidersHorizontal size={16} />
                  </button>
                }
              />
              <PopoverContent align="end" sideOffset={8} className="w-[228px] space-y-3 p-3">
                <div className="flex flex-wrap gap-1.5">
                  {KIND_OPTIONS.map((option) => {
                    const active = kindFilter === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setKindFilter(option.value);
                          if (pill.kind === "threads") setPill({ kind: "all" });
                          setFilterOpen(false);
                        }}
                        className={cn(
                          "rounded-full px-2.5 py-1 text-xs transition-colors",
                          active
                            ? "bg-primary font-medium text-primary-foreground"
                            : "bg-muted text-heading hover:bg-secondary",
                        )}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
                <div className="border-t border-border pt-2">
                  <Button
                    variant="ghost"
                    size="xs"
                    className="w-full justify-start"
                    onClick={() => {
                      setFilterOpen(false);
                      setTagManageOpen(true);
                    }}
                  >
                    <Tag size={13} /> 管理标签
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </div>

          {/* Row 2: single scrollable horizontal pill strip */}
          <nav
            aria-label="拾光分类"
            className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            <button
              type="button"
              aria-pressed={pill.kind === "all"}
              onClick={() => setPill({ kind: "all" })}
              className={cn(
                "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
                pill.kind === "all"
                  ? "bg-primary font-medium text-primary-foreground"
                  : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
              )}
            >
              全部
            </button>
            <button
              type="button"
              aria-pressed={pill.kind === "pinned"}
              onClick={() => setPill({ kind: "pinned" })}
              className={cn(
                "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
                pill.kind === "pinned"
                  ? "bg-primary font-medium text-primary-foreground"
                  : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
              )}
            >
              置顶
            </button>
            <button
              type="button"
              aria-pressed={pill.kind === "threads"}
              onClick={() => setPill({ kind: "threads" })}
              className={cn(
                "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
                pill.kind === "threads"
                  ? "bg-primary font-medium text-primary-foreground"
                  : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
              )}
            >
              线索
            </button>
            {tags.map((tag) => {
              const active = pill.kind === "tag" && pill.name === tag.name;
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPill({ kind: "tag", name: tag.name })}
                  className={cn(
                    "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
                    active
                      ? "bg-primary font-medium text-primary-foreground"
                      : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
                  )}
                >
                  #{tag.name}
                </button>
              );
            })}
          </nav>

          {/* Active date / attachment kind chips */}
          {hasFilters && pill.kind !== "threads" && (
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedDate && (
                <button
                  type="button"
                  onClick={() => setSelectedDate(null)}
                  className="glass-panel-strong inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-heading"
                >
                  <span>{dayHeaderWithDate(selectedDate)}</span>
                  <X size={11} className="text-muted-foreground" />
                </button>
              )}
              {kindFilter !== "all" && (
                <button
                  type="button"
                  onClick={() => setKindFilter("all")}
                  className="glass-panel-strong inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-heading"
                >
                  <span>{KIND_LABEL[kindFilter]}</span>
                  <X size={11} className="text-muted-foreground" />
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Main scrollable timeline or threads list */}
      <div
        ref={scrollRef}
        className="scroll-pad-island min-h-0 flex-1 overflow-y-auto px-3 pt-1 sm:px-4"
      >
        <div
          className={cn("single-col", groups.length >= 3 && pill.kind !== "threads" && "lg:pr-12")}
        >
          {pill.kind === "threads" ? (
            <ThreadsListView
              threads={threads}
              query={deferredSearch}
              loading={threadsQuery.isPending}
              onOpenThread={(id) => navigate(`/stream/threads/${encodeURIComponent(id)}`)}
            />
          ) : (
            <>
              {feed.isPending && orderedEntries.length === 0 && (
                <div className="flex justify-center py-16">
                  <Spinner className="text-muted-foreground/50" />
                </div>
              )}

              {!feed.isPending && orderedEntries.length === 0 && (
                <p className="py-20 text-center text-sm text-muted-foreground">
                  {deferredSearch || selectedDate || kindFilter !== "all" || pill.kind !== "all"
                    ? "没有匹配记录"
                    : "暂无记录"}
                </p>
              )}

              <div>
                {groups.map((group, groupIdx) => {
                  const isLastGroup = groupIdx === groups.length - 1;
                  return (
                    <section key={group.key} data-stream-day={group.key}>
                      <div className="relative flex items-center gap-2.5 px-1 pt-2 pb-1.5">
                        {groupIdx > 0 && (
                          <span
                            aria-hidden="true"
                            className="absolute inset-y-0 left-[5.25px] w-[1.5px] bg-warm/30"
                          />
                        )}
                        <span
                          className={cn(
                            "shrink-0 text-xs font-medium text-muted-foreground",
                            groupIdx > 0 && "pl-4",
                          )}
                        >
                          {group.label}
                        </span>
                        <span className="h-px flex-1 bg-border-strong/60" aria-hidden="true" />
                      </div>
                      <div>
                        {group.items.map((entry, idx) => {
                          const offlineItem = offlineMap.get(entry.id);
                          const isLastInFeed = isLastGroup && idx === group.items.length - 1;
                          return (
                            <MomentCard
                              key={entry.id}
                              entry={entry}
                              isLastInFeed={isLastInFeed}
                              isSelected={selectedSet.has(entry.id)}
                              isOffline={Boolean(offlineItem)}
                              offlineError={offlineItem?.error}
                              onOpenDetail={(target) => setDetailEntry(target)}
                              onOpenThread={(id) =>
                                navigate(`/stream/threads/${encodeURIComponent(id)}`)
                              }
                              onTagClick={(name) => setPill({ kind: "tag", name })}
                              onHandoff={(target) =>
                                queueHandoff([
                                  {
                                    id: target.id,
                                    kind: "stream",
                                    preview: firstLine(entryPreviewText(target), 90),
                                  },
                                ])
                              }
                              onShare={(target) => setShareTarget({ entry: target })}
                              onTogglePin={(target) => togglePin.mutate(target)}
                              onRequestSelect={(id) =>
                                setSelectedIds((current) =>
                                  current.includes(id) ? current : [...current, id],
                                )
                              }
                              onDelete={(target) => setDeleteTarget(target)}
                              onRetryOffline={offlineItem ? () => void triggerFlush() : undefined}
                              onDiscardOffline={
                                offlineItem
                                  ? () => void removeOfflineCapture(offlineItem.client_event_id)
                                  : undefined
                              }
                            />
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>

              {feed.hasNextPage && (
                <div className="flex justify-center py-4">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={feed.isFetchingNextPage}
                    onClick={() => void feed.fetchNextPage()}
                  >
                    {feed.isFetchingNextPage ? <Spinner className="size-3.5" /> : null}
                    加载更早记录
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {pill.kind !== "threads" && (
        <DateJumpRail dayKeys={groups.map((g) => g.key)} scrollRef={scrollRef} />
      )}

      {/* Multi-select batch handoff bar */}
      <StreamSelectionToolbar className="pointer-events-none absolute inset-x-3 bottom-[calc(var(--composer-bottom)+0.25rem)] z-20 flex justify-center sm:inset-x-4">
        <div className="floating-island pointer-events-auto flex animate-rise items-center gap-2 rounded-full py-1.5 pr-1.5 pl-4">
          <span
            role="status"
            aria-live="polite"
            className="text-xs font-medium text-heading tabular-nums"
          >
            已选 {selectedIds.length} 条
          </span>
          <StreamSelectionSelectAll className="inline-flex h-7 items-center rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-heading">
            全选
          </StreamSelectionSelectAll>
          <StreamSelectionClear className="inline-flex h-7 items-center rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-heading">
            清空
          </StreamSelectionClear>
          <Button
            variant="default"
            size="sm"
            onClick={() =>
              queueHandoff(
                serverEntries
                  .filter((entry) => selectedSet.has(entry.id))
                  .map((entry) => ({
                    id: entry.id,
                    kind: "stream" as const,
                    preview: firstLine(entryPreviewText(entry), 90),
                  })),
              )
            }
          >
            <Sparkles size={12} /> 和拾光聊聊
          </Button>
        </div>
      </StreamSelectionToolbar>

      {/* Single clean bottom-right ＋ FAB */}
      {selectedIds.length === 0 && (
        <div className="pointer-events-none absolute right-4 bottom-[calc(var(--composer-bottom)+0.25rem)] z-20">
          <button
            type="button"
            aria-label="记下一刻"
            title="记下一刻 (N)"
            onClick={() => openNewMoment()}
            className="pointer-events-auto flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-float transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <Plus size={20} />
          </button>
        </div>
      )}

      <NewMomentSheet
        open={newSheetOpen}
        onClose={() => {
          setNewSheetOpen(false);
          setNewSheetThreadId(undefined);
          setNewSheetFiles(undefined);
          setNewSheetContent(undefined);
          setNewSheetLinks(undefined);
        }}
        availableTags={tags}
        threads={threads}
        defaultThreadId={newSheetThreadId}
        initialFiles={newSheetFiles}
        initialContent={newSheetContent}
        initialLinks={newSheetLinks}
        onQueuedOffline={() => void reloadOffline()}
      />

      <MomentDetailSheet
        entry={detailEntry}
        availableTags={tags}
        threads={threads}
        onClose={() => {
          setDetailEntry(null);
          if (routeRootId && !legacyThreadId) navigate("/stream", { replace: true });
        }}
        onHandoff={(entry) =>
          queueHandoff([
            {
              id: entry.id,
              kind: "stream",
              preview: firstLine(entryPreviewText(entry), 90),
            },
          ])
        }
        onShare={(entry) => setShareTarget({ entry })}
        onOpenThread={(id) => navigate(`/stream/threads/${encodeURIComponent(id)}`)}
        onDeleted={(id) => {
          setSelectedIds((current) => current.filter((item) => item !== id));
        }}
      />

      {activeThreadId && (
        <ThreadDrawer
          threadId={activeThreadId}
          onClose={() => {
            setLegacyThreadId(null);
            navigate("/stream");
          }}
          onAppend={(id) => openNewMoment(id)}
          onHandoffThread={(id, title) =>
            queueHandoff([
              {
                id,
                kind: "stream_thread",
                preview: firstLine(title, 90),
              },
            ])
          }
          onShareThread={(detail) => setShareTarget({ thread: detail })}
          onOpenMoment={(entry) => setDetailEntry(entry)}
        />
      )}

      <ShareMomentModal
        open={shareTarget !== null}
        entry={shareTarget?.entry ?? null}
        thread={shareTarget?.thread ?? null}
        onClose={() => setShareTarget(null)}
      />

      <TagManageDialog
        open={tagManageOpen}
        tags={tags}
        onClose={() => setTagManageOpen(false)}
        onTagDeleted={(name) => {
          if (pill.kind === "tag" && pill.name === name) setPill({ kind: "all" });
        }}
        onTagRenamed={(from, to) => {
          if (pill.kind === "tag" && pill.name === from) setPill({ kind: "tag", name: to });
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="删除这条记录？"
        description="已带入对话的内容不受影响。"
        confirmLabel="确认删除"
        pending={remove.isPending}
        onConfirm={() => {
          if (deleteTarget) remove.mutate(deleteTarget.id);
        }}
      >
        {deleteTarget?.content && (
          <p className="line-clamp-3 text-xs leading-5 text-muted-foreground">
            {deleteTarget.content}
          </p>
        )}
      </ConfirmDialog>
    </StreamSelection>
  );
};
