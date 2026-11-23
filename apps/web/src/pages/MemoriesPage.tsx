import type { MemoryFile, MemoryRevision } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Clock3,
  FileText,
  History,
  PenLine,
  Save,
  Shield,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { DiffView } from "../components/DiffView";
import { Markdown } from "../components/Markdown";
import { useToast } from "../components/toast";
import { EmptyState, Modal, PageHeader, Spinner } from "../components/ui";
import { ApiRequestError, api } from "../lib/api";
import { cn, formatDateTime, shortPath, timeAgo } from "../lib/utils";

const CORE_PATH = "MEMORY.md";
const PROTECTED_PATHS = new Set([CORE_PATH, "instructions/instructions.md"]);

const revisionLabel = (revision: MemoryRevision): string =>
  revision.source_run_id ? "夜间 Dreaming 整理" : "手动编辑";

export const MemoriesPage = () => {
  const [params, setParams] = useSearchParams();
  const path = params.get("path") ?? CORE_PATH;
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [diffTarget, setDiffTarget] = useState<{
    path: string;
    revision: MemoryRevision;
  } | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const tree = useQuery({ queryKey: ["memories"], queryFn: api.memoryTree });
  const fileQuery = useQuery({
    queryKey: ["memory", path],
    queryFn: () => api.memoryFile(path),
    enabled: Boolean(path),
  });
  const file = fileQuery.data;
  const dirty = Boolean(file && content !== file.content_md);
  const protectedFile = PROTECTED_PATHS.has(path);

  useEffect(() => {
    setEditing(false);
  }, [path]);

  useEffect(() => {
    if (file && !editing) setContent(file.content_md);
  }, [file, editing]);

  const save = useMutation({
    mutationFn: () => {
      if (!file) throw new Error("文件尚未载入");
      return api.saveMemory(file.path, content, file.version);
    },
    onSuccess: async (result) => {
      queryClient.setQueryData<MemoryFile>(["memory", path], result.file);
      setEditing(false);
      await queryClient.invalidateQueries({ queryKey: ["memories"] });
      toast("记忆已保存", "success");
    },
    onError: async (error) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        setConflictOpen(true);
        await queryClient.invalidateQueries({ queryKey: ["memory", path] });
        void queryClient.invalidateQueries({ queryKey: ["memories"] });
        return;
      }
      toast(error instanceof Error ? error.message : "保存失败", "error");
    },
  });

  const remove = useMutation({
    mutationFn: () => api.deleteMemory(path),
    onSuccess: async () => {
      setDeleteOpen(false);
      setParams({ path: CORE_PATH }, { replace: true });
      await queryClient.invalidateQueries({ queryKey: ["memories"] });
      toast("记忆文件已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  const selectPath = (next: string) => {
    setParams({ path: next }, { replace: true });
  };

  const folders = tree.data?.folders ?? [];
  const totalFiles = folders.reduce((sum, folder) => sum + folder.files.length, 0) + 1;

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        eyebrow="Living Memory"
        title="活记忆"
        description="由夜间 Dreaming 与你共同维护的 Markdown 记忆。可以随时改写，每次变更都留有版本。"
        actions={
          <span className="chip bg-paper-card text-ink-mute">
            <Sparkles size={12} className="text-amber" />
            {totalFiles} 个文件
          </span>
        }
      />

      <div className="grid gap-5 lg:grid-cols-[250px_minmax(0,1fr)]">
        <aside className="lg:sticky lg:top-8 lg:self-start">
          <div className="card p-2.5">
            <div className="px-2 pt-1 pb-2 text-[10px] font-medium tracking-[0.16em] text-ink-faint uppercase">
              核心
            </div>
            <button
              type="button"
              className={cn(
                "flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm transition-colors",
                path === CORE_PATH
                  ? "bg-paper-deep text-ink"
                  : "text-ink-soft hover:bg-paper-deep/60",
              )}
              onClick={() => selectPath(CORE_PATH)}
            >
              <BookOpen size={14} className="shrink-0 text-amber" />
              <span className="truncate">记忆索引</span>
              <span className="ml-auto text-[10px] text-ink-faint">MEMORY.md</span>
            </button>

            {tree.isPending && (
              <div className="flex justify-center py-4">
                <Spinner className="text-ink-faint" />
              </div>
            )}

            {folders.map((folder) => (
              <div key={folder.name} className="mt-2">
                <div className="px-2 py-1.5 text-[10px] font-medium tracking-[0.12em] text-ink-faint uppercase">
                  {folder.name === "instructions" ? "行为准则" : folder.name}
                </div>
                <div className="space-y-0.5">
                  {folder.files.map((item) => (
                    <button
                      key={item.path}
                      type="button"
                      className={cn(
                        "flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors",
                        path === item.path
                          ? "bg-paper-deep text-ink"
                          : "text-ink-soft hover:bg-paper-deep/60",
                      )}
                      onClick={() => selectPath(item.path)}
                    >
                      <FileText size={13} className="mt-0.5 shrink-0 text-ink-faint" />
                      <span className="min-w-0">
                        <span className="block truncate text-[13px]">{item.title}</span>
                        <span className="mt-0.5 block truncate text-[10px] text-ink-faint">
                          {shortPath(item.path)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-3 px-2 text-[10px] leading-5 text-ink-faint">
            新文件由拾光在 Dreaming 中按需创建。这里展示的是长期沉淀，不是流水账。
          </p>
        </aside>

        <section className="min-w-0">
          {fileQuery.isPending && (
            <div className="card flex justify-center py-24">
              <Spinner className="text-ink-faint" />
            </div>
          )}

          {fileQuery.isError && (
            <EmptyState
              icon={<FileText size={36} className="text-ink-faint" />}
              title="找不到这个记忆文件"
              description="它可能已被删除。可以选择左侧的其他记忆。"
              action={
                <button type="button" className="btn-ghost" onClick={() => selectPath(CORE_PATH)}>
                  回到记忆索引
                </button>
              }
            />
          )}

          {file && (
            <div className="card overflow-hidden">
              <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line/70 px-5 py-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="font-display truncate text-lg font-semibold text-ink">
                      {file.title || shortPath(file.path)}
                    </h2>
                    {protectedFile && (
                      <span className="chip bg-paper-deep px-1.5 py-0.5 text-[10px] text-ink-mute">
                        <Shield size={10} /> 受保护
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-ink-faint">
                    <code>{file.path}</code>
                    <span>·</span>
                    <span>v{file.version}</span>
                    <span>·</span>
                    <span>
                      由 {file.updated_by} 更新于 {timeAgo(file.updated_at)}
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {editing ? (
                    <>
                      <button
                        type="button"
                        className="btn-ghost py-1.5 text-xs"
                        onClick={() => {
                          setEditing(false);
                          setContent(file.content_md);
                        }}
                      >
                        <X size={13} /> 取消
                      </button>
                      <button
                        type="button"
                        className="btn-primary py-1.5 text-xs"
                        disabled={!dirty || save.isPending}
                        onClick={() => save.mutate()}
                      >
                        {save.isPending ? <Spinner /> : <Save size={13} />} 保存
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn-ghost py-1.5 text-xs"
                        onClick={() => setEditing(true)}
                      >
                        <PenLine size={13} /> 编辑
                      </button>
                      {!protectedFile && (
                        <button
                          type="button"
                          aria-label="删除文件"
                          className="rounded-full p-2 text-ink-faint transition-colors hover:bg-[#f5e2dc] hover:text-clay"
                          onClick={() => setDeleteOpen(true)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </>
                  )}
                </div>
              </header>

              <div className="px-5 py-5">
                {editing ? (
                  <>
                    <textarea
                      value={content}
                      spellCheck={false}
                      className="min-h-[46vh] w-full resize-y rounded-xl border border-line bg-paper/60 px-4 py-3 font-mono text-[13px] leading-6 text-ink focus:border-amber-soft focus:outline-none"
                      onChange={(event) => setContent(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
                          event.preventDefault();
                          if (dirty && !save.isPending) save.mutate();
                        }
                      }}
                    />
                    <div className="mt-2 flex items-center justify-between text-[10px] text-ink-faint">
                      <span>{dirty ? "有未保存的修改" : "内容与已保存版本一致"}</span>
                      <span>Ctrl / ⌘ + S 保存 · Markdown</span>
                    </div>
                  </>
                ) : (
                  <article className="min-h-40">
                    {file.content_md.trim() ? (
                      <Markdown content={file.content_md} />
                    ) : (
                      <p className="py-10 text-center text-sm text-ink-faint">
                        这个文件还是空的。点击「编辑」写下第一段。
                      </p>
                    )}
                  </article>
                )}
              </div>

              {file.revisions.length > 0 && (
                <div className="border-t border-line/70 px-5 py-4">
                  <div className="mb-2 flex items-center gap-2 text-[11px] font-medium tracking-wider text-ink-mute">
                    <History size={13} /> 历史版本
                  </div>
                  <div className="space-y-1">
                    {file.revisions.slice(0, 6).map((revision) => (
                      <button
                        key={revision.id}
                        type="button"
                        className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-[11px] text-ink-mute transition-colors hover:bg-paper-deep/60 hover:text-ink"
                        onClick={() => setDiffTarget({ path: file.path, revision })}
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <Clock3 size={11} />
                          {formatDateTime(revision.created_at)}
                        </span>
                        <span className="text-ink-faint">{revisionLabel(revision)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="删除这个记忆文件？"
        footer={
          <>
            <button type="button" className="btn-ghost" onClick={() => setDeleteOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn-amber"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? <Spinner /> : null} 删除
            </button>
          </>
        }
      >
        <p className="text-sm leading-6 text-ink-soft">
          「{file?.title || path}」会从活记忆里移除。删除前的内容仍保留在历史版本中。
        </p>
      </Modal>

      <Modal
        open={conflictOpen}
        onClose={() => setConflictOpen(false)}
        title="文件已在别处更新"
        footer={
          <>
            <button type="button" className="btn-ghost" onClick={() => setConflictOpen(false)}>
              保留我的草稿
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setConflictOpen(false);
                setEditing(false);
              }}
            >
              载入最新版本
            </button>
          </>
        }
      >
        <p className="text-sm leading-6 text-ink-soft">
          可能是夜间 Dreaming
          或另一个标签页刚刚改过这个文件。为了不覆盖对方的修改，这次保存没有写入。
        </p>
      </Modal>

      <Modal
        open={diffTarget !== null}
        onClose={() => setDiffTarget(null)}
        title="版本变更"
        size="lg"
        footer={
          <button type="button" className="btn-ghost" onClick={() => setDiffTarget(null)}>
            关闭
          </button>
        }
      >
        {diffTarget && (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px] text-ink-mute">
              <code className="rounded bg-paper-deep px-1.5 py-0.5">{diffTarget.path}</code>
              <span>{formatDateTime(diffTarget.revision.created_at)}</span>
              <span>· {revisionLabel(diffTarget.revision)}</span>
            </div>
            <DiffView prev={diffTarget.revision.prev_md} next={diffTarget.revision.next_md} />
          </>
        )}
      </Modal>
    </div>
  );
};
