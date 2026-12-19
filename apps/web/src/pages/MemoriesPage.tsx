import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FolderPlus,
  FileUp,
  MessageCircle,
  Plus,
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
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  memoryFolderNameSchema,
  type MemoryFile,
  type MemoryFolder,
  type MemoryRevision,
} from "@shiguang/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useBootstrap } from "../lib/auth";
import { emitChatDraft } from "../lib/handoff";
import { useShellActions } from "../lib/shell-actions";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DiffView } from "../components/DiffView";
import { Markdown } from "../components/Markdown";
import { MemoryImportDialog } from "../components/MemoryImportDialog";
import { useToast } from "../components/toast";
import { ConfirmDialog, Field, EmptyState, Modal, Spinner } from "../components/ui";
import { ApiRequestError, api } from "../lib/api";
import { scopedKey, useCare } from "../lib/care";
import { formatDateTime, shortPath, stripMarkdownPreview, timeAgo } from "../lib/utils";

const PROFILE_PATH = "PROFILE.md";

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

const memoryBody = (content = "") =>
  content.replace(/^\s*<!-- shiguang source:.*-->\s*$/gm, "").trimEnd();

const NewMemoryDialog = ({
  folder,
  onClose,
  onCreated,
}: {
  folder?: string;
  onClose: () => void;
  onCreated: (name: string) => void;
}) => {
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const { viewMemberId } = useCare();
  const client = useQueryClient();
  const { toast } = useToast();
  const title = folder ? "新建文件" : "新建文件夹";
  const label = folder ? "文件名" : "文件夹名称";
  const create = useMutation({
    mutationFn: async () => {
      const value = name.trim();
      if (folder) {
        const fileName = value.replace(/\.md$/i, "");
        if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(fileName) || fileName.includes(".."))
          throw new Error("文件名不可用");
        const path = `${folder}/${fileName}.md`;
        const result = await api.saveMemory(path, body, 0);
        client.setQueryData(scopedKey("memory", viewMemberId, path), result.file);
        return path;
      }
      if (!memoryFolderNameSchema.safeParse(value).success) throw new Error("文件夹名称不可用");
      await api.createMemoryFolder({ name: value });
      return value;
    },
    onSuccess: async (value) => {
      await client.invalidateQueries({ queryKey: scopedKey("memories", viewMemberId) });
      onClose();
      onCreated(value);
    },
    onError: (error) =>
      toast(
        folder && error instanceof ApiRequestError && error.status === 409
          ? "文件已存在"
          : error.message,
        "error",
      ),
  });
  return (
    <Modal
      open
      title={title}
      size="sm"
      onClose={onClose}
      footer={
        <Button
          variant="brand"
          disabled={!name.trim() || create.isPending}
          onClick={() => create.mutate()}
        >
          创建
        </Button>
      }
    >
      <Field label={label}>
        <Input
          aria-label={label}
          value={name}
          maxLength={80}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      {folder && (
        <Textarea
          aria-label="文件内容"
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
      )}
    </Modal>
  );
};

const ProfileCard = ({ title, onOpen }: { title: string; onOpen: () => void }) => {
  const { viewMemberId, isCareView } = useCare();
  const queryKey = scopedKey("memory", viewMemberId, PROFILE_PATH);
  const profile = useQuery({ queryKey, queryFn: () => api.memoryFile(PROFILE_PATH) });
  const [draft, setDraft] = useState<{ content: string; version: number } | null>(null);
  const client = useQueryClient();
  const { toast } = useToast();
  const save = useMutation({
    mutationFn: (edit: NonNullable<typeof draft>) =>
      api.saveMemory(PROFILE_PATH, edit.content, edit.version),
    onSuccess: ({ file }) => {
      client.setQueryData(queryKey, file);
      setDraft(null);
      toast("已保存", "success");
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        void profile.refetch();
        toast("档案已更新，取消编辑可查看最新版", "error");
      } else toast(error.message, "error");
    },
  });
  const file = profile.data;
  const body = memoryBody(file?.content_md);
  return (
    <section className="today-card p-5">
      <header className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 text-[16px] font-medium wrap-anywhere text-heading">{title}</h2>
        {!isCareView && file && !draft && (
          <Button
            variant="ghost"
            size="sm"
            aria-label="编辑档案"
            onClick={() => setDraft({ content: body, version: file.version })}
          >
            <PenLine size={16} />
          </Button>
        )}
      </header>
      {draft && !isCareView ? (
        <>
          <Textarea
            aria-label="档案内容"
            className="mt-3 min-h-32 resize-y border-0 bg-transparent p-0 shadow-none"
            value={draft.content}
            disabled={save.isPending}
            onChange={(event) => setDraft({ ...draft, content: event.target.value })}
          />
          <div className="mt-3 flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={save.isPending}
              onClick={() => setDraft(null)}
            >
              取消
            </Button>
            <Button
              variant="brand"
              size="sm"
              disabled={save.isPending || draft.content === body}
              onClick={() => save.mutate(draft)}
            >
              保存
            </Button>
          </div>
        </>
      ) : (
        <button
          type="button"
          aria-label="查看档案"
          className="mt-2 block w-full text-left text-sm leading-6 wrap-anywhere whitespace-pre-line text-foreground"
          onClick={onOpen}
        >
          {profile.isPending ? <Spinner /> : stripMarkdownPreview(body, 320) || "暂无内容"}
        </button>
      )}
    </section>
  );
};

const MemoryHomeView = ({
  folders,
  treePending,
  title,
  onOpenFile,
  onOpenFolder,
}: {
  folders: MemoryFolder[];
  treePending: boolean;
  title: string;
  onOpenFile: (path: string) => void;
  onOpenFolder: (folder: string) => void;
}) => {
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const { isCareView } = useCare();
  const bootstrap = useBootstrap();
  const companionName = bootstrap.data?.companion.name.trim() || "拾光";
  const navigate = useNavigate();
  const shell = useShellActions();
  const chat = () => {
    emitChatDraft("帮我一起整理最近的记忆吧。");
    if (!shell?.isDesktop) navigate("/chat?draft=1");
  };
  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col">
        <header className="mb-4 flex items-center justify-between">
          <h1 className="text-[20px] leading-7 font-medium tracking-[-0.02em] text-heading">
            记忆
          </h1>
          {!isCareView && (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label="记忆操作"
                className="flex size-9 items-center justify-center rounded-full bg-white/80 text-heading shadow-soft hover:bg-white"
              >
                <Plus size={18} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-w-[calc(100vw-2rem)]">
                <DropdownMenuItem onSelect={() => setCreating(true)}>
                  <FolderPlus />
                  新建文件夹
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setImporting(true)}>
                  <FileUp />
                  导入文件
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={chat}>
                  <MessageCircle />
                  <span className="truncate">和{companionName}聊聊</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </header>
        <ProfileCard title={title} onOpen={() => onOpenFile(PROFILE_PATH)} />
        {importing && !isCareView && (
          <MemoryImportDialog
            folders={folders}
            onClose={() => setImporting(false)}
            onImported={onOpenFolder}
          />
        )}
        {creating && !isCareView && (
          <NewMemoryDialog onClose={() => setCreating(false)} onCreated={onOpenFolder} />
        )}

        {treePending && (
          <div className="flex justify-center py-8">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}

        <div className="mt-5 grid grid-cols-2 gap-3">
          {folders.map((folder) => (
            <button
              key={folder.name}
              type="button"
              onClick={() => onOpenFolder(folder.name)}
              className="flex min-h-[108px] flex-col justify-between rounded-[20px] bg-white/75 p-4 text-left shadow-lg transition-colors hover:bg-white/90"
            >
              <Folder size={21} className="text-warm-ink" />
              <div className="w-full min-w-0 pt-3">
                <div className="truncate text-[14px] leading-5 font-medium text-heading">
                  {folder.name}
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
  const { isCareView } = useCare();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const client = useQueryClient();
  const { toast } = useToast();
  const remove = useMutation({
    mutationFn: () => api.deleteMemoryFolder(folderName),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: scopedKey("memories", viewMemberId) });
      onBack();
    },
    onError: (error) => {
      void client.invalidateQueries({ queryKey: scopedKey("memories", viewMemberId) });
      setDeleting(false);
      toast(error.message, "error");
    },
  });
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
          <h1 className="min-w-0 flex-1 truncate text-[18px] leading-7 font-medium text-heading">
            {folderName}
          </h1>
          {!isCareView && folder && (
            <>
              {files.length === 0 && (
                <CircleIconButton label="删除文件夹" destructive onClick={() => setDeleting(true)}>
                  <Trash2 size={16} />
                </CircleIconButton>
              )}
              <Button
                variant="brand"
                size="sm"
                className="shrink-0"
                onClick={() => setCreating(true)}
              >
                <Plus size={14} />
                新建文件
              </Button>
            </>
          )}
        </header>
        {creating && !isCareView && (
          <NewMemoryDialog
            folder={folderName}
            onCreated={onOpenFile}
            onClose={() => setCreating(false)}
          />
        )}
        <ConfirmDialog
          open={deleting && !isCareView}
          onClose={() => setDeleting(false)}
          onConfirm={() => remove.mutate()}
          pending={remove.isPending}
          title="删除这个空文件夹？"
          confirmLabel="删除"
        />
        {files.length === 0 ? (
          <EmptyState title="暂无文件" />
        ) : (
          <div className="grid grid-cols-2 gap-3">
            {files.map((item, index) => {
              const loaded = index < previewTargets.length ? fileQueries[index]?.data : undefined;
              const preview = loaded?.content_md.trim()
                ? stripMarkdownPreview(memoryBody(loaded.content_md), 160)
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
  const requestedPath = params.get("path");
  const path =
    requestedPath === "MEMORY.md" || requestedPath?.startsWith("instructions/")
      ? null
      : requestedPath;
  const bootstrap = useBootstrap();
  const { careMember } = useCare();
  const title = `我对${careMember?.display_name ?? bootstrap.data?.me.display_name ?? "你"}的了解`;
  const folderParam = params.get("folder");
  const fromFolder = params.get("from");

  const [editVersion, setEditVersion] = useState<number | null>(null);
  const editing = editVersion !== null;
  const [content, setContent] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyDiff, setDiffTarget] = useState<{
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
  const diffRun = params.get("diff");
  const linkedRevision = diffRun && file?.revisions.find((item) => item.source_run_id === diffRun);
  const diffTarget =
    file && linkedRevision ? { path: file.path, revision: linkedRevision } : historyDiff;
  const closeDiff = () => {
    setDiffTarget(null);
    if (!diffRun) return;
    const next = new URLSearchParams(params);
    next.delete("diff");
    setParams(next, { replace: true });
  };
  const dirty = Boolean(file && content !== memoryBody(file.content_md));
  const protectedFile = path === PROFILE_PATH;

  useEffect(() => {
    setEditVersion(null);
    setHistoryOpen(false);
    setDeleteOpen(false);
    setConflictOpen(false);
    setDiffTarget(null);
  }, [path, viewMemberId]);

  useEffect(() => {
    if (file && !editing) setContent(memoryBody(file.content_md));
  }, [file, editing]);

  const navigateHome = () => setParams({}, { replace: false });
  const navigateFolder = (name: string) => setParams({ folder: name }, { replace: false });
  const navigateFile = (nextPath: string, from?: string) => {
    if (from) setParams({ path: nextPath, from }, { replace: false });
    else setParams({ path: nextPath }, { replace: false });
  };

  const backTargetFolder =
    fromFolder || (file && file.folder && file.path !== PROFILE_PATH ? file.folder : "");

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
      if (editVersion === null) throw new Error("未开始编辑");
      return api.saveMemory(file.path, content, editVersion);
    },
    onSuccess: async (result) => {
      if (path) {
        queryClient.setQueryData<MemoryFile>(scopedKey("memory", viewMemberId, path), result.file);
      }
      setEditVersion(null);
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
        key={viewMemberId + ":" + folderParam}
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
        key={viewMemberId}
        title={title}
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
                      setEditVersion(null);
                      setContent(memoryBody(file.content_md));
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
                    <CircleIconButton label="编辑记忆" onClick={() => setEditVersion(file.version)}>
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
          <div className="today-card p-5 wrap-anywhere">
            <h1 className="text-[18px] leading-7 font-medium text-heading">
              {protectedFile ? title : file.title || shortPath(file.path)}
            </h1>
            {diffRun && !linkedRevision && !fileQuery.isFetching && (
              <p className="text-sm text-muted-foreground">最近版本中找不到这次变更</p>
            )}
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

            {editing ? (
              <Textarea
                aria-label="记忆内容"
                value={content}
                spellCheck={false}
                className="mt-4 min-h-[45vh] resize-y border-0 bg-transparent p-0 font-mono text-sm leading-6 shadow-none"
                onChange={(event) => setContent(event.target.value)}
              />
            ) : (
              <article className="mt-4 min-h-32">
                {memoryBody(file.content_md) ? (
                  <Markdown content={memoryBody(file.content_md)} />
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
                setEditVersion(null);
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
        onClose={closeDiff}
        title="版本变更"
        size="lg"
        footer={
          <Button variant="ghost" onClick={closeDiff}>
            关闭
          </Button>
        }
      >
        {diffTarget && (
          <>
            <div className="mb-3 text-[11px] text-muted-foreground">
              {diffTarget.path} · {formatDateTime(diffTarget.revision.created_at)}
            </div>
            <DiffView
              prev={
                diffTarget.revision.prev_md === null
                  ? null
                  : memoryBody(diffTarget.revision.prev_md)
              }
              next={
                diffTarget.revision.next_md === null
                  ? null
                  : memoryBody(diffTarget.revision.next_md)
              }
            />
          </>
        )}
      </Modal>
    </div>
  );
};
