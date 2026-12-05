import type { CorridorAtom, CorridorListResponse } from "@shiguang/shared";
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Check,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { Modal, Spinner } from "../components/ui";
import { api } from "../lib/api";
import {
  mergePendingHandoff,
  readPendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "../lib/handoff";
import { useImeComposition } from "../lib/use-ime-composition";
import { cn, firstLine, formatDate, formatTime, groupByDay } from "../lib/utils";

interface UploadedImage {
  key: string;
  url: string;
}

type CorridorFeed = InfiniteData<CorridorListResponse, string | undefined>;
type CaptureInput = { content: string; image: UploadedImage | null };

const AtomBody = ({ atom }: { atom: CorridorAtom }) => (
  <>
    {atom.content && (
      <p className="text-[15px] leading-6 whitespace-pre-wrap text-foreground/90">{atom.content}</p>
    )}
    {atom.image_url && (
      <a
        href={atom.image_url}
        target="_blank"
        rel="noreferrer"
        className="mt-2 block w-fit overflow-hidden rounded-xl border border-border/70 bg-white"
      >
        <img
          src={atom.image_url}
          alt="回廊图片"
          loading="lazy"
          className="max-h-64 max-w-full object-cover"
        />
      </a>
    )}
  </>
);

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
  const thread = useQuery({
    queryKey: ["thread", rootId],
    queryFn: () => api.thread(rootId),
    refetchInterval: 10_000,
  });

  useEffect(() => {
    setReplyText("");
  }, [rootId]);

  const reply = useMutation({
    mutationFn: () =>
      api.reply(rootId, { content: replyText.trim(), client_event_id: crypto.randomUUID() }),
    onSuccess: async () => {
      setReplyText("");
      await queryClient.invalidateQueries({ queryKey: ["thread", rootId] });
      void queryClient.invalidateQueries({ queryKey: ["corridor"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "回复失败", "error"),
  });

  return (
    <Sheet open onOpenChange={(next) => !next && onClose()}>
      <SheetContent side="right" showCloseButton={false} className="gap-0 p-0">
        <SheetHeader className="flex-row items-center justify-between px-6 py-5">
          <SheetTitle>线索</SheetTitle>
          <Button variant="ghost" size="icon-sm" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </Button>
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-6 py-5">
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
              <div className="pb-4">
                <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground/80">
                  <span>{formatDate(thread.data.root.created_at)}</span>
                  <span>{formatTime(thread.data.root.created_at)}</span>
                </div>
                <AtomBody atom={thread.data.root} />
              </div>

              {thread.data.replies.map((item) => (
                <div key={item.id} className="ml-4 pl-4">
                  <div className="mb-1 text-[11px] text-muted-foreground/70">
                    {formatDate(item.created_at)} {formatTime(item.created_at)}
                  </div>
                  <AtomBody atom={item} />
                </div>
              ))}

              <Button
                variant="secondary"
                size="sm"
                className="w-full"
                onClick={() => onHandoff(thread.data.root)}
              >
                <Sparkles size={13} /> 和拾光聊聊这条记录
              </Button>
            </div>
          )}
        </div>

        <div className="px-6 py-5">
          <Textarea
            value={replyText}
            rows={2}
            placeholder="延续这条线索"
            className="max-h-32 min-h-12"
            onChange={(event) => setReplyText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (replyText.trim()) reply.mutate();
              }
            }}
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
      </SheetContent>
    </Sheet>
  );
};

export const CorridorPage = () => {
  const { rootId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [text, setText] = useState(() => localStorage.getItem("shiguang:corridor-draft") ?? "");
  const [image, setImage] = useState<UploadedImage | null>(null);
  const [uploading, setUploading] = useState(false);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search.trim());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<CorridorAtom | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const { compositionProps, isImeKeyEvent } = useImeComposition();
  const capturePendingRef = useRef(false);
  const stickRef = useRef(true);
  const initialScrollRef = useRef(false);
  const lastSelectedRef = useRef<string | null>(null);

  useEffect(() => {
    if (text) localStorage.setItem("shiguang:corridor-draft", text);
    else if (!capturePendingRef.current) localStorage.removeItem("shiguang:corridor-draft");
  }, [text]);

  useLayoutEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(Math.max(element.scrollHeight, 40), 176)}px`;
  }, [text]);

  const feed = useInfiniteQuery({
    queryKey: ["corridor", deferredSearch],
    queryFn: ({ pageParam }) =>
      api.listAtoms({
        ...(deferredSearch ? { q: deferredSearch } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
        limit: 30,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const atoms = useMemo(() => feed.data?.pages.flatMap((page) => page.items) ?? [], [feed.data]);
  const ordered = useMemo(() => [...atoms].reverse(), [atoms]);
  const groups = useMemo(() => groupByDay(ordered), [ordered]);
  const lastId = ordered.at(-1)?.id;

  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement;
      stickRef.current = doc.scrollHeight - window.scrollY - window.innerHeight < 220;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // 首次进入直接落到最新，避免从顶部平滑滑下；之后的新记录仍平滑跟随
  useLayoutEffect(() => {
    if (!lastId) return;
    const bottom = document.documentElement.scrollHeight;
    if (!initialScrollRef.current) {
      initialScrollRef.current = true;
      stickRef.current = true;
      window.scrollTo({ top: bottom, behavior: "instant" });
      return;
    }
    if (!stickRef.current) return;
    window.scrollTo({ top: bottom, behavior: "smooth" });
  }, [lastId]);

  useEffect(() => {
    setSelected(new Set());
    lastSelectedRef.current = null;
  }, [deferredSearch]);

  useEffect(() => {
    setSelected((current) => {
      const available = new Set(atoms.map((atom) => atom.id));
      const next = new Set([...current].filter((id) => available.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [atoms]);

  useEffect(() => {
    if (selected.size === 0 || rootId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setSelected(new Set());
      lastSelectedRef.current = null;
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected.size, rootId]);

  const capture = useMutation({
    mutationFn: (input: CaptureInput) =>
      api.createAtom({
        content: input.content,
        ...(input.image ? { image_r2_key: input.image.key } : {}),
        client_event_id: crypto.randomUUID(),
      }),
    onMutate: async (input) => {
      const key = ["corridor", deferredSearch] as const;
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<CorridorFeed>(key);
      const now = new Date().toISOString();
      const optimistic: CorridorAtom = {
        id: `optimistic-${crypto.randomUUID()}`,
        root_id: null,
        content: input.content,
        image_url: input.image?.url ?? null,
        reply_count: 0,
        is_handoff_linked: false,
        created_at: now,
        updated_at: now,
      };
      const matchesSearch =
        !deferredSearch || input.content.toLowerCase().includes(deferredSearch.toLowerCase());
      if (previous && matchesSearch) {
        queryClient.setQueryData<CorridorFeed>(key, {
          ...previous,
          pages: previous.pages.map((page, index) =>
            index === 0 ? { ...page, items: [optimistic, ...page.items] } : page,
          ),
        });
      }
      capturePendingRef.current = true;
      setText("");
      setImage(null);
      stickRef.current = true;
      inputRef.current?.focus();
      return { previous, input };
    },
    onSuccess: async () => {
      capturePendingRef.current = false;
      localStorage.removeItem("shiguang:corridor-draft");
      stickRef.current = true;
      await queryClient.invalidateQueries({ queryKey: ["corridor"] });
    },
    onError: (error, _input, context) => {
      capturePendingRef.current = false;
      const key = ["corridor", deferredSearch] as const;
      if (context?.previous) queryClient.setQueryData(key, context.previous);
      if (context?.input) {
        setText((current) =>
          current.trim() ? `${context.input.content}\n${current}` : context.input.content,
        );
        setImage((current) => current ?? context.input.image);
      }
      toast(error instanceof Error ? error.message : "记录失败", "error");
    },
  });

  const queueHandoff = (items: PendingHandoffItem[]) => {
    writePendingHandoff(mergePendingHandoff(readPendingHandoff(), items));
    setSelected(new Set());
    lastSelectedRef.current = null;
    navigate("/chat");
  };

  const update = useMutation({
    mutationFn: ({ id, content }: { id: string; content: string }) =>
      api.updateAtom(id, { content }),
    onSuccess: async (_data, variables) => {
      setEditingId(null);
      await queryClient.invalidateQueries({ queryKey: ["corridor"] });
      void queryClient.invalidateQueries({ queryKey: ["thread", variables.id] });
      toast("已更新", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "更新失败", "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteAtom(id),
    onSuccess: async (_data, id) => {
      setDeleteTarget(null);
      setSelected((current) => {
        if (!current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      if (rootId === id) navigate("/");
      await queryClient.invalidateQueries({ queryKey: ["corridor"] });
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

  const toggleSelect = (id: string, withRange: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      const anchor = lastSelectedRef.current;

      if (withRange && anchor) {
        const from = ordered.findIndex((atom) => atom.id === anchor);
        const to = ordered.findIndex((atom) => atom.id === id);
        if (from !== -1 && to !== -1) {
          const start = Math.min(from, to);
          const end = Math.max(from, to);
          const select = !current.has(id);
          for (let index = start; index <= end; index += 1) {
            const atomId = ordered[index]?.id;
            if (!atomId) continue;
            if (select) next.add(atomId);
            else next.delete(atomId);
          }
          lastSelectedRef.current = id;
          return next;
        }
      }

      if (next.has(id)) next.delete(id);
      else next.add(id);
      lastSelectedRef.current = id;
      return next;
    });
  };

  const clearSelection = () => {
    setSelected(new Set());
    lastSelectedRef.current = null;
  };

  const allSelected = atoms.length > 0 && atoms.every((atom) => selected.has(atom.id));

  const toggleSelectAll = () => {
    if (allSelected) {
      clearSelection();
      return;
    }
    setSelected(new Set(atoms.map((atom) => atom.id)));
    lastSelectedRef.current = ordered.at(-1)?.id ?? null;
  };

  const canCapture = Boolean(text.trim() || image) && !capture.isPending && !uploading;

  const submitCapture = () => {
    if (!canCapture) return;
    capture.mutate({ content: text.trim(), image });
  };

  return (
    <div className="flex min-h-[calc(100dvh-18rem)] flex-col md:min-h-[calc(100dvh-14rem)]">
      <header className="mb-3 flex items-center gap-3">
        <h1 className="text-xl leading-tight font-semibold tracking-[-0.02em] text-heading">
          时光回廊
        </h1>
      </header>

      <div className="mb-4 flex h-10 items-center gap-2 rounded-xl border border-input/80 bg-white/75 px-3 shadow-soft transition-colors focus-within:border-ring/40 focus-within:bg-white">
        <Search size={15} className="shrink-0 text-muted-foreground/55" />
        <input
          value={search}
          placeholder="搜索回廊…"
          className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/55"
          onChange={(event) => setSearch(event.target.value)}
        />
        {search && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="清除搜索"
            onClick={() => setSearch("")}
          >
            <X size={12} />
          </Button>
        )}
        {feed.isFetching && <Spinner className="shrink-0 text-muted-foreground/40" />}
      </div>

      {feed.isPending && (
        <div className="flex justify-center py-16">
          <Spinner className="text-muted-foreground/50" />
        </div>
      )}

      {!feed.isPending && atoms.length === 0 && (
        <p className="py-20 text-center text-sm text-muted-foreground/60">
          {deferredSearch ? "没有匹配记录" : "暂无记录"}
        </p>
      )}

      <div className={selected.size > 0 ? "selecting" : undefined}>
        {feed.hasNextPage && (
          <div className="flex justify-center py-3">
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

        {groups.map((group) => (
          <section key={group.key}>
            <div className="sticky top-12 z-10 -mx-2 bg-background/92 px-2 pt-4 pb-2 backdrop-blur-sm">
              <span className="text-[11px] font-medium tracking-[0.12em] text-muted-foreground/70 uppercase">
                {group.label}
              </span>
            </div>

            {group.items.map((atom) => {
              const isEditing = editingId === atom.id;
              const isSelected = selected.has(atom.id);
              const isOptimistic = atom.id.startsWith("optimistic-");
              return (
                <article
                  key={atom.id}
                  className="group relative -mx-2 flex gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-white/78"
                >
                  <div className="flex w-12 shrink-0 items-start gap-1 pt-0.5">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isSelected}
                      aria-label={isSelected ? "取消选择这条记录" : "选择这条记录"}
                      data-selected={isSelected}
                      className={cn(
                        "select-check relative mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors after:absolute after:-inset-3 after:content-['']",
                        isSelected
                          ? "border-brand bg-brand text-brand-foreground"
                          : "border-foreground/25 text-transparent hover:border-foreground/50",
                      )}
                      disabled={isOptimistic}
                      onClick={(event) => toggleSelect(atom.id, event.shiftKey)}
                    >
                      <Check size={10} aria-hidden="true" />
                    </button>
                    <div className="pt-px text-[11px] leading-4 text-muted-foreground/60 tabular-nums">
                      {formatTime(atom.created_at)}
                    </div>
                  </div>

                  <div className="min-w-0 flex-1 pr-10 transition-[padding] md:pr-0 md:group-hover:pr-24">
                    {atom.reply_count > 0 && (
                      <button
                        type="button"
                        className="mb-1 inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 text-[11px] text-accent-foreground transition-colors hover:bg-brand-soft"
                        onClick={() => navigate(`/corridor/${encodeURIComponent(atom.id)}`)}
                      >
                        <MessageSquare size={11} />
                        {atom.reply_count} 条回复
                      </button>
                    )}

                    {isEditing ? (
                      <div>
                        <Textarea
                          value={editText}
                          rows={3}
                          autoFocus
                          className="min-h-24 resize-y"
                          onChange={(event) => setEditText(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") setEditingId(null);
                            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                              event.preventDefault();
                              if (editText.trim()) {
                                update.mutate({ id: atom.id, content: editText.trim() });
                              }
                            }
                          }}
                        />
                        <div className="mt-2 flex justify-end gap-2">
                          <Button variant="ghost" size="sm" onClick={() => setEditingId(null)}>
                            取消
                          </Button>
                          <Button
                            size="sm"
                            disabled={!editText.trim() || update.isPending}
                            onClick={() => update.mutate({ id: atom.id, content: editText.trim() })}
                          >
                            保存
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <AtomBody atom={atom} />
                    )}

                    {!isEditing && (
                      <div className="reveal absolute top-1 right-2 flex items-center gap-0.5 rounded-full border border-border/70 bg-white/95 px-1 py-0.5 text-muted-foreground shadow-soft">
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="回应"
                          title="回应"
                          className="quick-action size-6 text-muted-foreground"
                          disabled={isOptimistic}
                          onClick={() => navigate(`/corridor/${encodeURIComponent(atom.id)}`)}
                        >
                          <MessageSquare size={13} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="和拾光聊聊"
                          title="和拾光聊聊"
                          className="quick-action size-6 text-muted-foreground"
                          disabled={isOptimistic}
                          onClick={() =>
                            queueHandoff([
                              {
                                id: atom.id,
                                preview: firstLine(atom.content.trim() || "图片记录", 90),
                              },
                            ])
                          }
                        >
                          <Sparkles size={12} />
                        </Button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label="更多操作"
                              title="更多操作"
                              className="size-6 text-muted-foreground"
                            >
                              <MoreHorizontal size={14} />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              disabled={isOptimistic}
                              onSelect={() => navigate(`/corridor/${encodeURIComponent(atom.id)}`)}
                            >
                              <MessageSquare /> 回应
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={isOptimistic}
                              onSelect={() =>
                                queueHandoff([
                                  {
                                    id: atom.id,
                                    preview: firstLine(atom.content.trim() || "图片记录", 90),
                                  },
                                ])
                              }
                            >
                              <Sparkles /> 和拾光聊聊
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() => {
                                setEditingId(atom.id);
                                setEditText(atom.content);
                              }}
                            >
                              <Pencil /> 编辑
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => setDeleteTarget(atom)}
                            >
                              <Trash2 /> 删除
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        ))}
      </div>

      <div className="sticky bottom-24 z-30 mt-auto pt-6 md:bottom-4">
        <div className="w-full rounded-[24px] border border-white/75 bg-white/90 p-2 shadow-float backdrop-blur-xl">
          <Textarea
            ref={inputRef}
            value={text}
            rows={1}
            placeholder="此刻在想什么？"
            className="max-h-44 min-h-10 resize-none overflow-hidden border-0 bg-transparent px-3 py-2 text-[14px] leading-6 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
            onChange={(event) => setText(event.target.value)}
            {...compositionProps}
            onPaste={(event) => {
              const file = [...event.clipboardData.files].find((item) =>
                item.type.startsWith("image/"),
              );
              if (!file) return;
              event.preventDefault();
              void upload(file);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || isImeKeyEvent(event)) return;
              event.preventDefault();
              submitCapture();
            }}
          />
          {image && (
            <div className="relative mt-1 ml-1 inline-block">
              <img
                src={image.url}
                alt="待记录的图片"
                className="max-h-36 rounded-xl border border-white/60 object-cover shadow-soft"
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
          <div className="flex items-center justify-between gap-2 px-2 pt-1">
            <div className="flex items-center gap-1">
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
                size="icon-sm"
                aria-label="添加图片"
                disabled={uploading}
                onClick={() => fileRef.current?.click()}
              >
                {uploading ? (
                  <Loader2 size={15} className="animate-spin" />
                ) : (
                  <ImagePlus size={15} />
                )}
              </Button>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={!canCapture}
              onClick={submitCapture}
              className="gap-1"
            >
              {capture.isPending ? <Spinner /> : <Check size={13} />} 记下
            </Button>
          </div>
        </div>
      </div>

      {selected.size > 0 && (
        <div className="fixed inset-x-0 bottom-56 z-30 flex justify-center px-4 md:bottom-40">
          <div className="glass-panel-strong flex animate-rise items-center gap-3 rounded-full py-2 pr-2 pl-4">
            <span role="status" aria-live="polite" className="text-xs text-foreground/80">
              已选 {selected.size} 条
            </span>
            {!allSelected && atoms.length > 1 && (
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                onClick={toggleSelectAll}
              >
                全选
              </Button>
            )}
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={clearSelection}
            >
              清空
            </Button>
            <Button
              size="sm"
              onClick={() =>
                queueHandoff(
                  atoms
                    .filter((atom) => selected.has(atom.id) && !atom.id.startsWith("optimistic-"))
                    .map((atom) => ({
                      id: atom.id,
                      preview: firstLine(atom.content.trim() || "图片记录", 90),
                    })),
                )
              }
            >
              <Sparkles size={13} /> 和拾光聊聊
            </Button>
          </div>
        </div>
      )}

      {rootId && (
        <ThreadDrawer
          rootId={rootId}
          onClose={() => navigate("/")}
          onHandoff={(atom) =>
            queueHandoff([
              { id: atom.id, preview: firstLine(atom.content.trim() || "图片记录", 90) },
            ])
          }
        />
      )}

      <Modal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="删除这条记录？"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                if (deleteTarget) remove.mutate(deleteTarget.id);
              }}
            >
              {remove.isPending ? <Spinner /> : null} 确认删除
            </Button>
          </>
        }
      >
        <p className="text-sm leading-6 text-foreground/80">
          记录与全部回复会从回廊移除，已带入对话的内容不受影响。
        </p>
        {deleteTarget?.content && (
          <p className="mt-3 line-clamp-3 text-xs leading-5 text-muted-foreground">
            {deleteTarget.content}
          </p>
        )}
      </Modal>
    </div>
  );
};
