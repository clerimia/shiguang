import type { CorridorAtom } from "@shiguang/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarDays,
  Check,
  ChevronRight,
  ImagePlus,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import {
  CorridorSelection,
  CorridorSelectionCheck,
  CorridorSelectionClear,
  CorridorSelectionSelectAll,
  CorridorSelectionToolbar,
} from "../components/CorridorSelection";
import { useToast } from "../components/toast";
import { ConfirmDialog, Spinner } from "../components/ui";
import { api, mediaUrl } from "../lib/api";
import { scopedKey, useCare } from "../lib/care";
import {
  mergePendingHandoff,
  readPendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "../lib/handoff";
import { DESKTOP_MEDIA_QUERY, useShellActions } from "../lib/shell-actions";
import { cn, dayKey, dayLabel, firstLine, formatDate, formatTime, groupByDay } from "../lib/utils";

interface UploadedImage {
  key: string;
  url: string;
}

const AtomBody = ({ atom, careMemberId }: { atom: CorridorAtom; careMemberId: string | null }) => {
  const imageSrc = mediaUrl(atom.image_url, careMemberId);
  return (
    <>
      {atom.content && (
        <p className="text-[14px] leading-[22px] whitespace-pre-wrap text-foreground">
          {atom.content}
        </p>
      )}
      {imageSrc && (
        <a
          href={imageSrc}
          target="_blank"
          rel="noreferrer"
          className="mt-2 block overflow-hidden rounded-xl border border-glass-border"
        >
          <img
            src={imageSrc}
            alt="回廊图片"
            loading="lazy"
            className="max-h-72 w-full object-cover"
          />
        </a>
      )}
    </>
  );
};

const ThreadDrawer = ({
  rootId,
  onClose,
  onHandoff,
}: {
  rootId: string;
  onClose: () => void;
  onHandoff: (atom: CorridorAtom) => void;
}) => {
  const [replyText, setReplyText] = useState("");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { careMemberId, viewMemberId, isCareView } = useCare();
  const thread = useQuery({
    queryKey: scopedKey("thread", viewMemberId, rootId),
    queryFn: () => api.thread(rootId),
    refetchInterval: 10_000,
  });

  useEffect(() => {
    setReplyText("");
  }, [rootId, viewMemberId]);

  const reply = useMutation({
    mutationFn: () =>
      api.reply(rootId, { content: replyText.trim(), client_event_id: crypto.randomUUID() }),
    onSuccess: async () => {
      setReplyText("");
      await queryClient.invalidateQueries({ queryKey: scopedKey("thread", viewMemberId, rootId) });
      void queryClient.invalidateQueries({ queryKey: scopedKey("corridor", viewMemberId) });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "回复失败", "error"),
  });

  return (
    <Sheet open side="right" onOpenChange={(next) => !next && onClose()}>
      <SheetContent showCloseButton={false} className="gap-0 p-0">
        <SheetHeader className="flex-row items-center justify-between px-6 py-4">
          <SheetTitle>线索</SheetTitle>
          <Button variant="ghost" size="icon-sm" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </Button>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-3">
          {thread.isPending && (
            <div className="flex justify-center py-14">
              <Spinner className="text-muted-foreground/50" />
            </div>
          )}
          {thread.isError && (
            <p className="py-10 text-center text-sm text-destructive">这条线索可能已经被删除。</p>
          )}
          {thread.data && (
            <div className="space-y-4">
              <div className="pb-2">
                <div className="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span>{formatDate(thread.data.root.created_at)}</span>
                  <span>{formatTime(thread.data.root.created_at)}</span>
                </div>
                <AtomBody atom={thread.data.root} careMemberId={careMemberId} />
              </div>

              {thread.data.replies.map((item) => (
                <div key={item.id} className="ml-3 border-l-2 border-border-strong pl-3">
                  <div className="mb-1 text-[11px] text-muted-foreground">
                    {formatDate(item.created_at)} {formatTime(item.created_at)}
                  </div>
                  <AtomBody atom={item} careMemberId={careMemberId} />
                </div>
              ))}

              {!isCareView && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  onClick={() => onHandoff(thread.data.root)}
                >
                  <Sparkles size={13} /> 和拾光聊聊这条记录
                </Button>
              )}
            </div>
          )}
        </div>

        {!isCareView && (
          <div className="shrink-0 px-6 py-4">
            <Textarea
              value={replyText}
              rows={2}
              autoResize
              submitShortcut="mod+enter"
              onSubmit={() => {
                if (replyText.trim() && !reply.isPending) reply.mutate();
              }}
              placeholder="延续这条线索"
              className="max-h-32 min-h-12"
              onChange={(event) => setReplyText(event.target.value)}
            />
            <div className="mt-2 flex justify-end">
              <Button
                size="sm"
                disabled={!replyText.trim() || reply.isPending}
                onClick={() => reply.mutate()}
              >
                {reply.isPending ? <Spinner /> : <Send size={13} />} 追加
              </Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
};

export const CorridorPage = () => {
  const { rootId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const shell = useShellActions();
  const { careMemberId, viewMemberId, isCareView, setCareMember } = useCare();
  const [text, setText] = useState(() => localStorage.getItem("shiguang:corridor-draft") ?? "");
  const [image, setImage] = useState<UploadedImage | null>(null);
  const [uploading, setUploading] = useState(false);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [seenDates, setSeenDates] = useState<Set<string>>(() => new Set());
  const deferredSearch = useDeferredValue(search.trim());
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<CorridorAtom | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const initialScrollRef = useRef(false);

  useEffect(() => {
    if (!searchOpen) return;
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [searchOpen]);

  useEffect(() => {
    if (text) localStorage.setItem("shiguang:corridor-draft", text);
    else localStorage.removeItem("shiguang:corridor-draft");
  }, [text]);

  useEffect(() => {
    setSelectedIds([]);
    setEditingId(null);
    setEditText("");
    setDeleteTarget(null);
    setSeenDates(new Set());
    initialScrollRef.current = false;
    stickRef.current = true;
  }, [viewMemberId]);

  const dateRange = useMemo(() => {
    if (!selectedDate) return null;
    const [year, month, day] = selectedDate.split("-").map(Number);
    if (!year || !month || !day) return null;
    return {
      from: new Date(year, month - 1, day, 0, 0, 0, 0).toISOString(),
      to: new Date(year, month - 1, day + 1, 0, 0, 0, 0).toISOString(),
    };
  }, [selectedDate]);

  const feed = useInfiniteQuery({
    queryKey: scopedKey("corridor", viewMemberId, deferredSearch, selectedDate),
    queryFn: ({ pageParam }) =>
      api.listAtoms({
        ...(deferredSearch ? { q: deferredSearch } : {}),
        ...(dateRange ?? {}),
        ...(pageParam ? { cursor: pageParam } : {}),
        limit: 30,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const atoms = useMemo(() => feed.data?.pages.flatMap((page) => page.items) ?? [], [feed.data]);
  const ordered = useMemo(() => [...atoms].reverse(), [atoms]);
  const orderedIds = useMemo(() => ordered.map((atom) => atom.id), [ordered]);
  const groups = useMemo(() => groupByDay(ordered), [ordered]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const lastId = ordered.at(-1)?.id;

  useEffect(() => {
    const nextDates = atoms.map((atom) => dayKey(atom.created_at));
    setSeenDates((current) => {
      if (!deferredSearch && !selectedDate) {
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
  }, [atoms, deferredSearch, selectedDate]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !lastId) return;
    if (!initialScrollRef.current) {
      initialScrollRef.current = true;
      stickRef.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
      return;
    }
    if (!stickRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [lastId]);

  useEffect(() => {
    setSelectedIds([]);
  }, [deferredSearch, selectedDate]);

  useEffect(() => {
    const available = new Set(atoms.map((atom) => atom.id));
    setSelectedIds((current) => {
      const next = current.filter((id) => available.has(id));
      return next.length === current.length ? current : next;
    });
  }, [atoms]);

  const capture = useMutation({
    mutationFn: () =>
      api.createAtom({
        content: text.trim(),
        ...(image ? { image_r2_key: image.key } : {}),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: async () => {
      setText("");
      setImage(null);
      localStorage.removeItem("shiguang:corridor-draft");
      stickRef.current = true;
      await queryClient.invalidateQueries({ queryKey: scopedKey("corridor", viewMemberId) });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "记录失败", "error"),
  });

  const queueHandoff = (items: PendingHandoffItem[]) => {
    writePendingHandoff(mergePendingHandoff(readPendingHandoff(), items));
    setSelectedIds([]);
    if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) {
      navigate("/chat");
    }
  };

  const update = useMutation({
    mutationFn: ({ id, content }: { id: string; content: string }) =>
      api.updateAtom(id, { content }),
    onSuccess: async (_data, variables) => {
      setEditingId(null);
      await queryClient.invalidateQueries({ queryKey: scopedKey("corridor", viewMemberId) });
      void queryClient.invalidateQueries({
        queryKey: scopedKey("thread", viewMemberId, variables.id),
      });
      toast("已更新", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "更新失败", "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteAtom(id),
    onSuccess: async (_data, id) => {
      setDeleteTarget(null);
      setSelectedIds((current) => current.filter((item) => item !== id));
      if (rootId === id) navigate("/corridor");
      await queryClient.invalidateQueries({ queryKey: scopedKey("corridor", viewMemberId) });
      toast("已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const result = await api.uploadImage(file);
      setImage({ key: result.r2_key, url: result.url });
    } catch (error) {
      toast(error instanceof Error ? error.message : "图片上传失败", "error");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const canCapture = Boolean(text.trim() || image) && !capture.isPending && !uploading;

  return (
    <CorridorSelection
      value={selectedIds}
      items={orderedIds}
      onValueChange={(next) => setSelectedIds(next)}
      className="relative flex h-full min-h-0 flex-col"
    >
      <header className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-2 px-3 pt-2 pb-3 sm:px-4">
        <div className="single-col flex items-center justify-end gap-2">
          {selectedDate && (
            <span className="pointer-events-auto inline-flex h-8 items-center gap-1 rounded-full border border-glass-border bg-white/85 px-2.5 text-[12px] text-heading shadow-soft backdrop-blur-md">
              <span className="tabular-nums">{dayLabel(selectedDate)}</span>
              <button
                type="button"
                aria-label="清除日期筛选"
                onClick={() => setSelectedDate(null)}
                className="flex size-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading"
              >
                <X size={11} />
              </button>
            </span>
          )}

          <button
            type="button"
            aria-label="搜索回廊"
            aria-expanded={searchOpen}
            onClick={() => setSearchOpen((prev) => !prev)}
            className={cn(
              "pointer-events-auto flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white",
              (searchOpen || Boolean(deferredSearch)) && "bg-white text-brand",
            )}
          >
            <Search size={15} />
          </button>

          <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label="按日期筛选"
                  className={cn(
                    "pointer-events-auto flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white",
                    (calendarOpen || Boolean(selectedDate)) && "bg-white text-brand",
                  )}
                >
                  <CalendarDays size={15} />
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
        </div>

        {searchOpen && (
          <div className="pointer-events-auto mx-auto flex h-10 w-full max-w-[420px] animate-fade items-center gap-2 rounded-full border border-glass-border bg-white/90 px-3.5 shadow-float backdrop-blur-xl">
            <Search size={14} className="shrink-0 text-muted-foreground" />
            <input
              ref={searchInputRef}
              value={search}
              placeholder="搜索回廊…"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearchOpen(false);
              }}
            />
            {feed.isFetching && <Spinner className="shrink-0 text-muted-foreground/60" />}
            {search && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setSearch("")}
                className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              >
                <X size={12} />
              </button>
            )}
            <button
              type="button"
              aria-label="关闭搜索"
              onClick={() => setSearchOpen(false)}
              className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <X size={13} />
            </button>
          </div>
        )}
      </header>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto px-3 sm:px-4",
          isCareView && shell?.isDesktop ? "scroll-pad-nav" : "scroll-pad-island",
          searchOpen ? "pt-26" : "pt-14",
        )}
      >
        <div className="single-col">
          {feed.isPending && (
            <div className="flex justify-center py-16">
              <Spinner className="text-muted-foreground/50" />
            </div>
          )}

          {!feed.isPending && atoms.length === 0 && (
            <p className="py-20 text-center text-sm text-muted-foreground">
              {deferredSearch || selectedDate ? "没有匹配记录" : "暂无记录"}
            </p>
          )}

          {feed.hasNextPage && (
            <div className="flex justify-center py-2">
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={feed.isFetchingNextPage}
                onClick={() => void feed.fetchNextPage()}
              >
                {feed.isFetchingNextPage ? <Spinner /> : null} 加载更早的记录
              </Button>
            </div>
          )}

          <div className="space-y-4">
            {groups.map((group) => (
              <section key={group.key}>
                <div className="px-1 pb-2">
                  <span className="text-[12px] font-medium text-muted-foreground">
                    {group.label}
                  </span>
                </div>

                <div className="space-y-2.5">
                  {group.items.map((atom) => {
                    const isEditing = !isCareView && editingId === atom.id;
                    const isSelected = !isCareView && selectedSet.has(atom.id);
                    return (
                      <article
                        key={atom.id}
                        className={cn(
                          "today-card group rounded-[20px] px-4 py-3.5 transition-colors hover:bg-white/95",
                          isSelected && "border-brand/50 bg-white",
                        )}
                      >
                        <div className="mb-1.5 flex min-h-6 items-center justify-between gap-2">
                          <span className="text-[11px] leading-4 text-muted-foreground tabular-nums">
                            {formatTime(atom.created_at)}
                          </span>

                          <div className="flex items-center gap-1.5">
                            {!isEditing && (!isCareView || atom.reply_count > 0) && (
                              <div className="reveal flex items-center gap-0.5 text-muted-foreground">
                                {(!isCareView || atom.reply_count > 0) && (
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    title="回应"
                                    aria-label="回应"
                                    className="size-6 rounded-full text-muted-foreground hover:text-heading"
                                    onClick={() =>
                                      navigate(`/corridor/${encodeURIComponent(atom.id)}`)
                                    }
                                  >
                                    <MessageSquare size={13} />
                                  </Button>
                                )}
                                {!isCareView && (
                                  <>
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      aria-label="和拾光聊聊"
                                      className="h-6 gap-1 rounded-full px-2 text-[11px] text-muted-foreground hover:text-heading"
                                      onClick={() =>
                                        queueHandoff([
                                          {
                                            id: atom.id,
                                            preview: firstLine(
                                              atom.content.trim() || "图片记录",
                                              90,
                                            ),
                                          },
                                        ])
                                      }
                                    >
                                      <Sparkles size={11} /> 聊聊
                                    </Button>
                                    <DropdownMenu>
                                      <DropdownMenuTrigger
                                        render={
                                          <Button
                                            variant="ghost"
                                            size="icon-xs"
                                            aria-label="更多操作"
                                            className="size-6 rounded-full text-muted-foreground hover:text-heading"
                                          >
                                            <MoreHorizontal size={14} />
                                          </Button>
                                        }
                                      />
                                      <DropdownMenuContent align="end">
                                        <DropdownMenuItem
                                          value="edit"
                                          onSelect={() => {
                                            setEditingId(atom.id);
                                            setEditText(atom.content);
                                          }}
                                        >
                                          <Pencil /> 编辑
                                        </DropdownMenuItem>
                                        <DropdownMenuItem
                                          value="delete"
                                          variant="destructive"
                                          onSelect={() => setDeleteTarget(atom)}
                                        >
                                          <Trash2 /> 删除
                                        </DropdownMenuItem>
                                      </DropdownMenuContent>
                                    </DropdownMenu>
                                  </>
                                )}
                              </div>
                            )}

                            {!isCareView && (
                              <CorridorSelectionCheck
                                value={atom.id}
                                aria-label={isSelected ? "取消选择这条记录" : "选择这条记录"}
                                className={cn(
                                  "select-check relative flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-colors after:absolute after:-inset-2 after:content-['']",
                                  isSelected
                                    ? "border-brand bg-brand text-brand-foreground"
                                    : "border-foreground/25 text-transparent hover:border-foreground/50",
                                )}
                              >
                                <Check size={10} aria-hidden="true" />
                              </CorridorSelectionCheck>
                            )}
                          </div>
                        </div>

                        {isEditing ? (
                          <div>
                            <Textarea
                              value={editText}
                              rows={3}
                              autoFocus
                              submitShortcut="mod+enter"
                              onSubmit={() => {
                                if (editText.trim() && !update.isPending) {
                                  update.mutate({ id: atom.id, content: editText.trim() });
                                }
                              }}
                              className="min-h-24 resize-y bg-white"
                              onChange={(event) => setEditText(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Escape") setEditingId(null);
                              }}
                            />
                            <div className="mt-2 flex justify-end gap-2">
                              <Button variant="ghost" size="sm" onClick={() => setEditingId(null)}>
                                取消
                              </Button>
                              <Button
                                variant="brand"
                                size="sm"
                                disabled={!editText.trim() || update.isPending}
                                onClick={() =>
                                  update.mutate({ id: atom.id, content: editText.trim() })
                                }
                              >
                                保存
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <AtomBody atom={atom} careMemberId={careMemberId} />
                        )}

                        {atom.reply_count > 0 && !isEditing && (
                          <button
                            type="button"
                            onClick={() => navigate(`/corridor/${encodeURIComponent(atom.id)}`)}
                            className="mt-2.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-heading"
                          >
                            <MessageSquare size={11} />
                            <span>{atom.reply_count} 条回复</span>
                            <ChevronRight size={11} />
                          </button>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        </div>
      </div>

      {(!isCareView || !shell?.isDesktop) && (
        <div className="floating-composer-wrap px-3 sm:px-4">
          <div className="single-col space-y-2">
            {isCareView ? (
              <div className="floating-island pointer-events-auto mx-auto flex h-11 w-fit items-center gap-2.5 rounded-full px-4 text-[13px] font-medium">
                <span className="size-2 shrink-0 rounded-full bg-warm" aria-hidden="true" />
                <span className="text-muted-foreground">仅查看</span>
                <span className="text-border-strong" aria-hidden="true">
                  ·
                </span>
                <button
                  type="button"
                  onClick={() => setCareMember(null)}
                  className="text-heading transition-colors hover:text-brand"
                >
                  返回我的
                </button>
              </div>
            ) : (
              <>
                <CorridorSelectionToolbar className="pointer-events-auto flex justify-center">
                  <div className="floating-island flex animate-rise items-center gap-2 rounded-full py-1.5 pr-1.5 pl-3.5">
                    <span
                      role="status"
                      aria-live="polite"
                      className="text-xs font-medium text-heading"
                    >
                      已选 {selectedIds.length} 条
                    </span>
                    <CorridorSelectionSelectAll className="inline-flex h-7 items-center rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground">
                      全选
                    </CorridorSelectionSelectAll>
                    <CorridorSelectionClear className="inline-flex h-7 items-center rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground">
                      清空
                    </CorridorSelectionClear>
                    <Button
                      variant="brand"
                      size="sm"
                      onClick={() =>
                        queueHandoff(
                          atoms
                            .filter((atom) => selectedSet.has(atom.id))
                            .map((atom) => ({
                              id: atom.id,
                              preview: firstLine(atom.content.trim() || "图片记录", 90),
                            })),
                        )
                      }
                    >
                      <Sparkles size={12} /> 和拾光聊聊
                    </Button>
                  </div>
                </CorridorSelectionToolbar>

                <div className="floating-island pointer-events-auto rounded-[26px] p-1.5">
                  {image && (
                    <div className="relative mt-1 mb-2 inline-block">
                      <img
                        src={image.url}
                        alt="待记录的图片"
                        className="max-h-32 rounded-xl border border-glass-border object-cover"
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        size="icon-xs"
                        aria-label="移除图片"
                        className="absolute -top-2 -right-2 rounded-full"
                        onClick={() => setImage(null)}
                      >
                        <X size={12} />
                      </Button>
                    </div>
                  )}
                  <div className="flex items-end gap-2">
                    <input
                      ref={fileRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      className="hidden"
                      onChange={(event) => void upload(event.target.files?.[0])}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="添加图片"
                      disabled={uploading}
                      onClick={() => fileRef.current?.click()}
                      className="mb-0.5 shrink-0 rounded-full"
                    >
                      {uploading ? (
                        <Loader2 size={15} className="animate-spin" />
                      ) : (
                        <ImagePlus size={15} />
                      )}
                    </Button>
                    <Textarea
                      ref={inputRef}
                      value={text}
                      rows={1}
                      autoResize
                      submitShortcut="mod+enter"
                      onSubmit={() => {
                        if (canCapture) capture.mutate();
                      }}
                      placeholder="此刻在想什么？"
                      className="max-h-36 min-h-8 flex-1 resize-none border-0 bg-transparent px-0 py-1.5 text-[14px] leading-5 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
                      onChange={(event) => setText(event.target.value)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      disabled={!canCapture}
                      onClick={() => capture.mutate()}
                      className="mb-0.5 shrink-0 gap-1"
                    >
                      {capture.isPending ? <Spinner /> : <Check size={13} />} 记下
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {rootId && (
        <ThreadDrawer
          rootId={rootId}
          onClose={() => navigate("/corridor")}
          onHandoff={(atom) =>
            queueHandoff([
              { id: atom.id, preview: firstLine(atom.content.trim() || "图片记录", 90) },
            ])
          }
        />
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="删除这条记录？"
        description="记录与全部回复会从回廊移除，已带入对话的内容不受影响。"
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
    </CorridorSelection>
  );
};
