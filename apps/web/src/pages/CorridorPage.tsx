import type { CorridorAtom } from "@shiguang/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ImagePlus,
  Link2,
  Loader2,
  MessageSquare,
  Pencil,
  Search,
  Send,
  Sparkles,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useToast } from "../components/toast";
import { EmptyState, Modal, PageHeader, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { cn, formatDate, formatTime, groupByDay, timeAgo } from "../lib/utils";

interface UploadedImage {
  key: string;
  url: string;
}

const AtomBody = ({ atom }: { atom: CorridorAtom }) => (
  <>
    {atom.content && (
      <p className="text-[14px] leading-7 whitespace-pre-wrap text-ink-soft">{atom.content}</p>
    )}
    {atom.image_url && (
      <a
        href={atom.image_url}
        target="_blank"
        rel="noreferrer"
        className="mt-2 block overflow-hidden rounded-xl border border-line/70"
      >
        <img
          src={atom.image_url}
          alt="回廊图片"
          loading="lazy"
          className="max-h-80 w-full object-cover"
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
  onHandoff: (id: string) => void;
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
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, [onClose]);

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
    <div className="fixed inset-0 z-40">
      <button
        type="button"
        aria-label="关闭线索"
        className="absolute inset-0 bg-ink/20 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <aside className="absolute inset-y-0 right-0 flex w-full max-w-md flex-col border-l border-line bg-paper shadow-[var(--shadow-float)]">
        <header className="flex items-center justify-between border-b border-line/70 px-5 py-4">
          <div className="flex items-center gap-2">
            <MessageSquare size={16} className="text-amber" />
            <h2 className="font-display text-lg font-semibold text-ink">线索</h2>
            {thread.data && (
              <span className="ml-1 text-[11px] text-ink-faint">
                {thread.data.replies.length} 条回复
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭"
            className="rounded-full p-1.5 text-ink-mute hover:bg-paper-deep hover:text-ink"
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {thread.isPending && (
            <div className="flex justify-center py-14">
              <Spinner className="text-ink-faint" />
            </div>
          )}
          {thread.isError && (
            <p className="py-10 text-center text-sm text-clay">这条线索可能已经被删除。</p>
          )}
          {thread.data && (
            <div className="space-y-4">
              <div className="rounded-2xl border border-line bg-paper-card/80 p-4">
                <div className="mb-2 flex items-center gap-2 text-[11px] text-ink-faint">
                  <span>{formatDate(thread.data.root.created_at)}</span>
                  <span>{formatTime(thread.data.root.created_at)}</span>
                  {thread.data.root.is_handoff_linked && (
                    <span className="chip bg-moss-wash px-1.5 py-0.5 text-[10px] text-moss">
                      <Link2 size={10} /> 已移交
                    </span>
                  )}
                </div>
                <AtomBody atom={thread.data.root} />
              </div>

              {thread.data.replies.map((item) => (
                <div key={item.id} className="ml-5 border-l-2 border-line pl-4">
                  <div className="mb-1 text-[10px] text-ink-faint">
                    {formatDate(item.created_at)} {formatTime(item.created_at)}
                  </div>
                  <AtomBody atom={item} />
                </div>
              ))}

              {thread.data.replies.length === 0 && (
                <p className="py-4 text-center text-xs text-ink-faint">
                  还没有补充。线索可以从一句后续开始。
                </p>
              )}

              <button
                type="button"
                className="btn-ghost w-full text-xs"
                onClick={() => onHandoff(thread.data.root.id)}
              >
                <Sparkles size={13} /> 把这条线索交给拾光
              </button>
            </div>
          )}
        </div>

        <div className="border-t border-line/70 px-4 py-3">
          <textarea
            value={replyText}
            rows={2}
            placeholder="延续这条线索…"
            className="input max-h-32 min-h-12 resize-none"
            onChange={(event) => setReplyText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (replyText.trim()) reply.mutate();
              }
            }}
          />
          <div className="mt-2 flex items-center justify-between">
            <span className="text-[10px] text-ink-faint">追加不会惊动 AI</span>
            <button
              type="button"
              className="btn-primary py-1.5 text-xs"
              disabled={!replyText.trim() || reply.isPending}
              onClick={() => reply.mutate()}
            >
              {reply.isPending ? <Spinner /> : <Send size={13} />} 追加
            </button>
          </div>
        </div>
      </aside>
    </div>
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

  useEffect(() => {
    if (text) localStorage.setItem("shiguang:corridor-draft", text);
    else localStorage.removeItem("shiguang:corridor-draft");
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
  const groups = useMemo(() => groupByDay(atoms), [atoms]);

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
      await queryClient.invalidateQueries({ queryKey: ["corridor"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "记录失败", "error"),
  });

  const handoff = useMutation({
    mutationFn: (ids: string[]) =>
      api.sendChat({ handoff_root_ids: ids, client_event_id: crypto.randomUUID() }),
    onSuccess: () => {
      setSelected(new Set());
      void queryClient.invalidateQueries({ queryKey: ["corridor"] });
      navigate("/chat");
      toast("已交给拾光，正在后台整理", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "移交失败", "error"),
  });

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

  const toggleSpace = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const canCapture = Boolean(text.trim() || image) && !capture.isPending && !uploading;

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        eyebrow="Time Corridor"
        title="时光回廊"
        description="随手记下此刻。写下即落库，不触发对话，也不打扰任何人。"
        actions={
          <span className="chip bg-paper-card text-ink-mute">
            <Sun size={12} className="text-amber" />
            {deferredSearch ? `${atoms.length} 条匹配` : `${atoms.length} 条记录`}
          </span>
        }
      />

      <section className="card mb-6 p-4">
        <textarea
          value={text}
          rows={3}
          placeholder="此刻在想什么？一个念头、一句话、一张图…"
          className="max-h-60 min-h-20 w-full resize-none bg-transparent px-1 text-[15px] leading-7 text-ink placeholder:text-ink-faint focus:outline-none"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              if (canCapture) capture.mutate();
            }
          }}
        />
        {image && (
          <div className="relative mt-2 inline-block">
            <img
              src={image.url}
              alt="待记录的图片"
              className="max-h-44 rounded-xl border border-line object-cover"
            />
            <button
              type="button"
              aria-label="移除图片"
              className="absolute -top-2 -right-2 rounded-full border border-line bg-paper-card p-1 text-ink-mute shadow-sm hover:text-clay"
              onClick={() => setImage(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}
        <div className="mt-2 flex items-center justify-between gap-2 border-t border-line/60 pt-2.5">
          <div className="flex items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              onChange={(event) => void upload(event.target.files?.[0])}
            />
            <button
              type="button"
              className="btn-ghost px-2.5 py-1.5 text-xs"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              {uploading ? <Loader2 size={14} className="animate-spin" /> : <ImagePlus size={14} />}
              图片
            </button>
            <span className="hidden text-[10px] text-ink-faint sm:inline">
              Ctrl / ⌘ + Enter 记下 · 不会唤醒 AI
            </span>
          </div>
          <button
            type="button"
            className="btn-primary py-1.5 text-xs"
            disabled={!canCapture}
            onClick={() => capture.mutate()}
          >
            {capture.isPending ? <Spinner /> : <Check size={14} />} 记下
          </button>
        </div>
      </section>

      <div className="mb-6 flex items-center gap-2">
        <div className="relative flex-1">
          <Search
            size={14}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-faint"
          />
          <input
            value={search}
            placeholder="搜索回廊…"
            className="input bg-paper-card/60 pl-9"
            onChange={(event) => setSearch(event.target.value)}
          />
          {search && (
            <button
              type="button"
              aria-label="清除搜索"
              className="absolute top-1/2 right-3 -translate-y-1/2 text-ink-faint hover:text-ink"
              onClick={() => setSearch("")}
            >
              <X size={13} />
            </button>
          )}
        </div>
        {feed.isFetching && <Spinner className="text-ink-faint" />}
      </div>

      {feed.isPending && (
        <div className="flex justify-center py-16">
          <Spinner className="text-ink-faint" />
        </div>
      )}

      {!feed.isPending && atoms.length === 0 && (
        <EmptyState
          icon={<Sun size={40} className="text-amber-soft" />}
          title={deferredSearch ? "没有找到相关记录" : "回廊还是空的"}
          description={
            deferredSearch
              ? "换个词试试。搜索会同时匹配线索与其回复。"
              : "从今天的第一条开始吧。它不需要完整，也不需要有用。"
          }
        />
      )}

      <div className="space-y-9">
        {groups.map((group) => (
          <section key={group.key}>
            <div className="mb-3 flex items-center gap-3">
              <span className="text-[11px] font-medium tracking-[0.16em] text-ink-faint">
                {group.label}
              </span>
              <span className="h-px flex-1 bg-line/70" />
              <span className="text-[10px] text-ink-faint">{group.items.length}</span>
            </div>
            <div className="space-y-3">
              {group.items.map((atom) => {
                const isEditing = editingId === atom.id;
                const isSelected = selected.has(atom.id);
                return (
                  <article
                    key={atom.id}
                    className={cn(
                      "card group relative p-4 transition-colors",
                      isSelected && "border-amber-soft bg-amber-wash/30",
                    )}
                  >
                    <div className="mb-2 flex items-center gap-2 text-[10px] text-ink-faint">
                      <span>{timeAgo(atom.created_at)}</span>
                      <span>·</span>
                      <span>{formatTime(atom.created_at)}</span>
                      {atom.is_handoff_linked && (
                        <span className="chip bg-moss-wash px-1.5 py-0.5 text-[10px] text-moss">
                          <Link2 size={10} /> 已移交给拾光
                        </span>
                      )}
                      {atom.reply_count > 0 && (
                        <span className="ml-auto inline-flex items-center gap-1">
                          <MessageSquare size={11} />
                          {atom.reply_count}
                        </span>
                      )}
                    </div>

                    {isEditing ? (
                      <div>
                        <textarea
                          value={editText}
                          rows={3}
                          autoFocus
                          className="input min-h-24 resize-y"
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
                          <button
                            type="button"
                            className="btn-ghost py-1 text-xs"
                            onClick={() => setEditingId(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn-primary py-1 text-xs"
                            disabled={!editText.trim() || update.isPending}
                            onClick={() => update.mutate({ id: atom.id, content: editText.trim() })}
                          >
                            保存
                          </button>
                        </div>
                      </div>
                    ) : (
                      <AtomBody atom={atom} />
                    )}

                    {!isEditing && (
                      <div className="mt-3 flex items-center gap-1 border-t border-line/50 pt-2.5">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] text-ink-mute transition-colors hover:bg-paper-deep hover:text-ink"
                          onClick={() => navigate(`/corridor/${encodeURIComponent(atom.id)}`)}
                        >
                          <MessageSquare size={12} />
                          {atom.reply_count > 0 ? `${atom.reply_count} 条回复` : "展开线索"}
                        </button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] text-ink-mute transition-colors hover:bg-paper-deep hover:text-ink"
                          onClick={() => {
                            setEditingId(atom.id);
                            setEditText(atom.content);
                          }}
                        >
                          <Pencil size={12} /> 编辑
                        </button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] text-ink-mute transition-colors hover:bg-[#f5e2dc] hover:text-clay"
                          onClick={() => setDeleteTarget(atom)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                        <button
                          type="button"
                          className={cn(
                            "ml-auto inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                            isSelected
                              ? "border-amber bg-amber text-white"
                              : "border-line text-ink-mute hover:border-line-strong hover:text-ink",
                          )}
                          onClick={() => toggleSpace(atom.id)}
                        >
                          {isSelected ? <Check size={11} /> : <Sparkles size={11} />}
                          {isSelected ? "已选" : "交给拾光"}
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </section>
        ))}
      </div>

      {feed.hasNextPage && (
        <div className="mt-8 flex justify-center">
          <button
            type="button"
            className="btn-ghost text-xs"
            disabled={feed.isFetchingNextPage}
            onClick={() => void feed.fetchNextPage()}
          >
            {feed.isFetchingNextPage ? <Spinner /> : null} 加载更早的记录
          </button>
        </div>
      )}

      {selected.size > 0 && (
        <div className="fixed inset-x-0 bottom-20 z-30 flex justify-center px-4 md:bottom-6">
          <div className="animate-rise flex items-center gap-3 rounded-full border border-line bg-paper-card px-3 py-2 shadow-[var(--shadow-float)]">
            <span className="pl-1 text-xs text-ink-soft">已选 {selected.size} 条</span>
            <button
              type="button"
              className="text-[11px] text-ink-mute hover:text-ink"
              onClick={() => setSelected(new Set())}
            >
              清空
            </button>
            <button
              type="button"
              className="btn-primary py-1.5 text-xs"
              disabled={handoff.isPending}
              onClick={() => handoff.mutate([...selected])}
            >
              {handoff.isPending ? <Spinner /> : <Sparkles size={13} />} 交给拾光
            </button>
          </div>
        </div>
      )}

      {rootId && (
        <ThreadDrawer
          rootId={rootId}
          onClose={() => navigate("/")}
          onHandoff={(id) => handoff.mutate([id])}
        />
      )}

      <Modal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="删除这条记录？"
        footer={
          <>
            <button type="button" className="btn-ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn-amber"
              disabled={remove.isPending}
              onClick={() => {
                if (deleteTarget) remove.mutate(deleteTarget.id);
              }}
            >
              {remove.isPending ? <Spinner /> : null} 确认删除
            </button>
          </>
        }
      >
        <p className="text-sm leading-6 text-ink-soft">
          删除后，这条记录与它的全部回复会从回廊中移除。已经移交给拾光的上下文不会被撤回。
        </p>
        {deleteTarget?.content && (
          <p className="mt-3 rounded-xl bg-paper-deep/60 px-3 py-2 text-xs leading-5 text-ink-mute">
            {deleteTarget.content.slice(0, 160)}
            {deleteTarget.content.length > 160 ? "…" : ""}
          </p>
        )}
      </Modal>
    </div>
  );
};
