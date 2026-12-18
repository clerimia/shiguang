import type { MemoryFile, MemoryFolder, MemoryRevision } from "@shiguang/shared";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookMarked,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Folder,
  History,
  PenLine,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DiffView } from "../components/DiffView";
import { Markdown } from "../components/Markdown";
import { useToast } from "../components/toast";
import { ConfirmDialog, EmptyState, Modal, Spinner } from "../components/ui";
import { ApiRequestError, api } from "../lib/api";
import { scopedKey, useCare } from "../lib/care";
import { formatDateTime, shortPath, stripMarkdownPreview, timeAgo } from "../lib/utils";

const CORE_PATH = "MEMORY.md";
const PROTECTED_PATHS = new Set([CORE_PATH, "instructions/instructions.md"]);

const folderLabel = (name: string): string => (name === "instructions" ? "行为准则" : name);

const CircleIconButton = ({
  label,
  onClick,
  disabled,
  destructive,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  children: React.ReactNode;
}) => (
  <button
    type="button"
    aria-label={label}
    disabled={disabled}
    onClick={onClick}
    className={
      destructive
        ? "flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-muted-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white hover:text-destructive disabled:opacity-45"
        : "flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white disabled:opacity-45"
    }
  >
    {children}
  </button>
);

const MemoryHomeView = ({
  folders,
  treePending,
  viewMemberId,
  onOpenFile,
  onOpenFolder,
}: {
  folders: MemoryFolder[];
  treePending: boolean;
  viewMemberId: string;
  onOpenFile: (path: string) => void;
  onOpenFolder: (folder: string) => void;
}) => {
  const coreQuery = useQuery({
    queryKey: scopedKey("memory", viewMemberId, CORE_PATH),
    queryFn: () => api.memoryFile(CORE_PATH),
  });
  const coreFile = coreQuery.data;

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col">
        <h1 className="mb-4 text-[20px] leading-7 font-medium tracking-[-0.02em] text-heading">
          记忆
        </h1>

        <button
          type="button"
          onClick={() => onOpenFile(CORE_PATH)}
          className="w-full rounded-[24px] bg-white/85 p-5 text-left shadow-lg transition-colors hover:bg-white/95"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-warm-soft text-warm-ink">
                <BookOpen size={16} />
              </span>
              <span className="truncate text-[16px] leading-6 font-medium text-heading">
                {coreFile?.title || "记忆索引"}
              </span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
          </div>

          <div className="mt-1.5 text-[11px] text-muted-foreground">
            {coreFile ? `更新于 ${timeAgo(coreFile.updated_at)}` : "MEMORY.md"}
          </div>

          <div className="my-3 border-t border-border" />

          {coreQuery.isPending ? (
            <div className="flex justify-center py-6">
              <Spinner className="text-muted-foreground/50" />
            </div>
          ) : (
            <p className="mask-fade-b line-clamp-4 min-h-16 text-[13px] leading-5 whitespace-pre-line text-foreground/80">
              {coreFile?.content_md.trim()
                ? stripMarkdownPreview(coreFile.content_md, 220)
                : "暂无内容"}
            </p>
          )}
        </button>

        <div className="mt-6 mb-3 text-[12px] font-medium text-muted-foreground">全部</div>

        {treePending && (
          <div className="flex justify-center py-8">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}

        {!treePending && folders.length === 0 && (
          <EmptyState title="还没有分类记忆" className="py-10" />
        )}

        <div className="grid grid-cols-2 gap-3">
          {folders.map((folder) => (
            <button
              key={folder.name}
              type="button"
              onClick={() => onOpenFolder(folder.name)}
              className="flex min-h-[108px] flex-col justify-between rounded-[20px] bg-white/75 p-4 text-left shadow-lg transition-colors hover:bg-white/90"
            >
              <span className="flex size-8 items-center justify-center rounded-xl bg-secondary/70 text-foreground/80">
                {folder.name === "instructions" ? <BookMarked size={16} /> : <Folder size={16} />}
              </span>
              <div className="min-w-0 pt-3">
                <div className="truncate text-[14px] leading-5 font-medium text-heading">
                  {folderLabel(folder.name)}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                  {folder.files.length} 项
                </div>
              </div>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

const MemoryFolderView = ({
  folderName,
  folder,
  viewMemberId,
  onBack,
  onOpenFile,
}: {
  folderName: string;
  folder: MemoryFolder | undefined;
  viewMemberId: string;
  onBack: () => void;
  onOpenFile: (path: string) => void;
}) => {
  const files = folder?.files ?? [];
  const previewTargets = files.slice(0, 20);
  const fileQueries = useQueries({
    queries: previewTargets.map((item) => ({
      queryKey: scopedKey("memory", viewMemberId, item.path),
      queryFn: () => api.memoryFile(item.path),
      staleTime: 60_000,
    })),
  });

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col">
        <header className="mb-5 flex items-center gap-3">
          <CircleIconButton label="返回记忆首页" onClick={onBack}>
            <ChevronLeft size={17} />
          </CircleIconButton>
          <h1 className="min-w-0 truncate text-[18px] leading-7 font-medium text-heading">
            {folderLabel(folderName)}
          </h1>
        </header>

        {files.length === 0 ? (
          <EmptyState
            title="这个文件夹还是空的"
            action={
              <Button variant="secondary" size="sm" onClick={onBack}>
                回到全部记忆
              </Button>
            }
          />
        ) : (
          <div className="grid grid-cols-2 gap-3">
            {files.map((item, index) => {
              const loaded = index < previewTargets.length ? fileQueries[index]?.data : undefined;
              const preview = loaded?.content_md.trim()
                ? stripMarkdownPreview(loaded.content_md, 160)
                : "";
              return (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => onOpenFile(item.path)}
                  className="flex h-[196px] flex-col rounded-[20px] bg-white/85 p-4 text-left shadow-lg transition-colors hover:bg-white/95"
                >
                  <div className="line-clamp-2 text-[14px] leading-5 font-medium text-heading">
                    {item.title || shortPath(item.path)}
                  </div>
                  <div className="mt-1 shrink-0 text-[11px] text-muted-foreground">
                    更新于 {timeAgo(item.updated_at)}
                  </div>
                  <div className="my-2.5 shrink-0 border-t border-border" />
                  <p className="mask-fade-b min-h-0 flex-1 overflow-hidden text-[12px] leading-[18px] whitespace-pre-line text-foreground/75">
                    {preview || "…"}
                  </p>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export const MemoriesPage = () => {
  const [params, setParams] = useSearchParams();
  const path = params.get("path");
  const folderParam = params.get("folder");
  const fromFolder = params.get("from");

  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [diffTarget, setDiffTarget] = useState<{
    path: string;
    revision: MemoryRevision;
  } | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { viewMemberId, isCareView } = useCare();

  const tree = useQuery({ queryKey: scopedKey("memories", viewMemberId), queryFn: api.memoryTree });
  const fileQuery = useQuery({
    queryKey: scopedKey("memory", viewMemberId, path ?? ""),
    queryFn: () => api.memoryFile(path!),
    enabled: Boolean(path),
  });
  const file = fileQuery.data;
  const dirty = Boolean(file && content !== file.content_md);
  const protectedFile = Boolean(path && PROTECTED_PATHS.has(path));

  useEffect(() => {
    setEditing(false);
    setHistoryOpen(false);
    setDeleteOpen(false);
    setConflictOpen(false);
    setDiffTarget(null);
  }, [path, viewMemberId]);

  useEffect(() => {
    if (file && !editing) setContent(file.content_md);
  }, [file, editing]);

  const navigateHome = () => setParams({}, { replace: false });
  const navigateFolder = (name: string) => setParams({ folder: name }, { replace: false });
  const navigateFile = (nextPath: string, from?: string) => {
    if (from) setParams({ path: nextPath, from }, { replace: false });
    else setParams({ path: nextPath }, { replace: false });
  };

  const backTargetFolder =
    fromFolder || (file && file.folder && file.path !== CORE_PATH ? file.folder : "");

  const navigateBackFromFile = () => {
    if (backTargetFolder) {
      setParams({ folder: backTargetFolder }, { replace: true });
    } else {
      setParams({}, { replace: true });
    }
  };

  const save = useMutation({
    mutationFn: () => {
      if (!file) throw new Error("文件尚未载入");
      return api.saveMemory(file.path, content, file.version);
    },
    onSuccess: async (result) => {
      if (path) {
        queryClient.setQueryData<MemoryFile>(scopedKey("memory", viewMemberId, path), result.file);
      }
      setEditing(false);
      await queryClient.invalidateQueries({ queryKey: scopedKey("memories", viewMemberId) });
      toast("记忆已保存", "success");
    },
    onError: async (error) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        setConflictOpen(true);
        if (path) {
          await queryClient.invalidateQueries({
            queryKey: scopedKey("memory", viewMemberId, path),
          });
        }
        void queryClient.invalidateQueries({ queryKey: scopedKey("memories", viewMemberId) });
        return;
      }
      toast(error instanceof Error ? error.message : "保存失败", "error");
    },
  });

  const remove = useMutation({
    mutationFn: () => api.deleteMemory(path!),
    onSuccess: async () => {
      setDeleteOpen(false);
      navigateBackFromFile();
      await queryClient.invalidateQueries({ queryKey: scopedKey("memories", viewMemberId) });
      toast("记忆文件已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  useShortcut(
    "mod+s",
    () => {
      save.mutate();
    },
    {
      when: () => !isCareView && editing && dirty && !save.isPending,
      allowInInput: true,
      description: "保存记忆",
    },
  );

  const folders = tree.data?.folders ?? [];

  if (!path && folderParam) {
    const activeFolder = folders.find((f) => f.name === folderParam);
    return (
      <MemoryFolderView
        folderName={folderParam}
        folder={activeFolder}
        viewMemberId={viewMemberId}
        onBack={navigateHome}
        onOpenFile={(nextPath) => navigateFile(nextPath, folderParam)}
      />
    );
  }

  if (!path) {
    return (
      <MemoryHomeView
        folders={folders}
        treePending={tree.isPending}
        viewMemberId={viewMemberId}
        onOpenFile={(nextPath) => navigateFile(nextPath)}
        onOpenFolder={(name) => navigateFolder(name)}
      />
    );
  }

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col">
        <header className="mb-4 flex items-center justify-between gap-3">
          <CircleIconButton label="返回" onClick={navigateBackFromFile}>
            <ChevronLeft size={17} />
          </CircleIconButton>

          {file && (
            <div className="flex items-center gap-2">
              {editing ? (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setEditing(false);
                      setContent(file.content_md);
                    }}
                  >
                    <X size={13} /> 取消
                  </Button>
                  <Button
                    variant="brand"
                    size="sm"
                    disabled={!dirty || save.isPending}
                    onClick={() => save.mutate()}
                  >
                    {save.isPending ? <Spinner /> : <Save size={13} />} 保存
                  </Button>
                </>
              ) : (
                <>
                  {file.revisions.length > 0 && (
                    <CircleIconButton label="历史版本" onClick={() => setHistoryOpen(true)}>
                      <History size={15} />
                    </CircleIconButton>
                  )}
                  {!isCareView && (
                    <CircleIconButton label="编辑记忆" onClick={() => setEditing(true)}>
                      <PenLine size={15} />
                    </CircleIconButton>
                  )}
                  {!isCareView && !protectedFile && (
                    <CircleIconButton
                      label="删除文件"
                      destructive
                      onClick={() => setDeleteOpen(true)}
                    >
                      <Trash2 size={15} />
                    </CircleIconButton>
                  )}
                </>
              )}
            </div>
          )}
        </header>

        {fileQuery.isPending && (
          <div className="flex justify-center py-16">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}

        {fileQuery.isError && (
          <EmptyState
            title="找不到这个记忆文件"
            action={
              <Button variant="secondary" size="sm" onClick={navigateHome}>
                回到记忆首页
              </Button>
            }
          />
        )}

        {file && (
          <div className="rounded-[24px] bg-white/85 p-5 shadow-lg">
            <h1 className="text-[18px] leading-7 font-medium text-heading">
              {file.title || shortPath(file.path)}
            </h1>
            <div className="mt-1 text-[11px] text-muted-foreground">
              {file.path} · v{file.version} · {timeAgo(file.updated_at)}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span>
                来源{" "}
                {file.source
                  ? `${file.source.actor}${file.source.run_id ? ` · ${file.source.run_id}` : ""}`
                  : "未知"}
              </span>
              <span>被 {file.references.length} 次运行引用</span>
            </div>

            <div className="my-4 border-t border-border" />

            {editing ? (
              <Textarea
                value={content}
                spellCheck={false}
                className="min-h-[45vh] resize-y rounded-2xl bg-muted px-4 py-3 font-mono text-sm leading-6 focus-visible:bg-white"
                onChange={(event) => setContent(event.target.value)}
              />
            ) : (
              <article className="min-h-32">
                {file.content_md.trim() ? (
                  <Markdown content={file.content_md} />
                ) : (
                  <p className="text-sm text-muted-foreground">空</p>
                )}
              </article>
            )}
          </div>
        )}
      </div>

      <Modal
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title="历史版本"
        footer={
          <Button variant="ghost" onClick={() => setHistoryOpen(false)}>
            关闭
          </Button>
        }
      >
        {file && (
          <div className="divide-y divide-border rounded-2xl bg-white shadow-soft">
            {file.revisions.map((revision) => (
              <button
                key={revision.id}
                type="button"
                className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-[13px] text-foreground transition-colors hover:bg-muted"
                onClick={() => {
                  setHistoryOpen(false);
                  setDiffTarget({ path: file.path, revision });
                }}
              >
                <span className="flex items-center gap-2">
                  <Clock3 size={14} className="text-muted-foreground" />
                  {formatDateTime(revision.created_at)}
                </span>
                <ChevronRight size={14} className="text-muted-foreground" />
              </button>
            ))}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => remove.mutate()}
        title="删除这个记忆文件？"
        description={`「${file?.title || path}」会从活记忆中移除。`}
        confirmLabel="删除"
        pending={remove.isPending}
      />

      <Modal
        open={conflictOpen}
        onClose={() => setConflictOpen(false)}
        title="文件已在别处更新"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConflictOpen(false)}>
              保留我的草稿
            </Button>
            <Button
              variant="brand"
              onClick={() => {
                setConflictOpen(false);
                setEditing(false);
              }}
            >
              载入最新版本
            </Button>
          </>
        }
      >
        <p className="text-sm leading-6 text-foreground">这次保存没有写入。</p>
      </Modal>

      <Modal
        open={diffTarget !== null}
        onClose={() => setDiffTarget(null)}
        title="版本变更"
        size="lg"
        footer={
          <Button variant="ghost" onClick={() => setDiffTarget(null)}>
            关闭
          </Button>
        }
      >
        {diffTarget && (
          <>
            <div className="mb-3 text-[11px] text-muted-foreground">
              {diffTarget.path} · {formatDateTime(diffTarget.revision.created_at)}
            </div>
            <DiffView prev={diffTarget.revision.prev_md} next={diffTarget.revision.next_md} />
          </>
        )}
      </Modal>
    </div>
  );
};
