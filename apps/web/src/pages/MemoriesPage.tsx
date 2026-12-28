import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  ChevronLeft,
  FileUp,
  Folder,
  FolderPlus,
  History,
  MessageCircle,
  PenLine,
  Plus,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { memoryFolderNameSchema, type MemoryFile, type MemoryFolder } from "@shiguang/shared";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Markdown } from "../components/Markdown";
import { MemoryConflict, MemoryHistory } from "../components/MemoryDialogs";
import { MemoryImportDialog } from "../components/MemoryImportDialog";
import { useToast } from "../components/toast";
import { ConfirmDialog, EmptyState, Field, Modal, Spinner } from "../components/ui";
import { ApiRequestError, api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { emitChatDraft } from "../lib/handoff";
import { useShellActions } from "../lib/shell-actions";
import { formatDateTime, shortPath, stripMarkdownPreview, timeAgo } from "../lib/utils";

const PROFILE_PATH = "PROFILE.md";
const INDEX_PATH = "MEMORY.md";
const SOUL_PATH = "SOUL.md";

const memoryPath = (raw: string | null) => {
  const path = raw?.normalize("NFC").trim();
  if (!path || /^(instructions|vault)\//i.test(path) || /\\|%(25|2e|2f|5c)/i.test(path))
    return null;
  if (
    path.split("/").some((part) => !part || part !== part.trim() || part === "." || part === "..")
  )
    return null;
  const core = [PROFILE_PATH, INDEX_PATH, SOUL_PATH].find(
    (name) => name.toLowerCase() === path.toLowerCase(),
  );
  return core === SOUL_PATH ? null : (core ?? path);
};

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
  <Button
    variant="secondary"
    size="icon"
    aria-label={label}
    disabled={disabled}
    onClick={onClick}
    className={destructive ? "text-muted-foreground hover:text-destructive" : undefined}
  >
    {children}
  </Button>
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
  const client = useQueryClient();
  const { toast } = useToast();
  const title = folder ? "新建文件" : "新建文件夹";
  const label = folder ? "文件名" : "文件夹名称";
  const create = useMutation({
    mutationFn: async () => {
      const value = name.trim();
      if (folder) {
        if (!memoryFolderNameSchema.safeParse(folder).success) throw new Error("文件夹名称不可用");
        const fileName = value.replace(/\.md$/i, "");
        if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(fileName) || fileName.includes(".."))
          throw new Error("文件名不可用");
        const path = `${folder}/${fileName}.md`;
        const result = await api.saveMemory(path, body, 0);
        client.setQueryData(["memory", path], result.file);
        return path;
      }
      if (!memoryFolderNameSchema.safeParse(value).success) throw new Error("文件夹名称不可用");
      await api.createMemoryFolder({ name: value });
      return value;
    },
    onSuccess: async (value) => {
      await client.invalidateQueries({ queryKey: ["memories"] });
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
  const queryKey = ["memory", PROFILE_PATH] as const;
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
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[16px] font-medium wrap-anywhere text-heading">{title}</h2>
          {file?.updated_at && (
            <div className="mt-1 text-[11px] text-muted-foreground tabular-nums">
              更新于 {timeAgo(file.updated_at)}
            </div>
          )}
        </div>
        {file && !draft && (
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
      {draft ? (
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
  const bootstrap = useBootstrap();
  const companionName = bootstrap.data?.bot.name.trim() || "拾光";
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
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label="记忆操作"
              className="flex size-9 items-center justify-center rounded-full bg-white/80 text-heading shadow-soft backdrop-blur-md hover:bg-white"
            >
              <Plus size={18} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-[calc(100vw-2rem)]">
              <DropdownMenuItem onSelect={() => onOpenFile(INDEX_PATH)}>
                <BookOpen />
                记忆索引
              </DropdownMenuItem>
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
        </header>
        <ProfileCard title={title} onOpen={() => onOpenFile(PROFILE_PATH)} />
        {importing && (
          <MemoryImportDialog
            folders={folders}
            onClose={() => setImporting(false)}
            onImported={onOpenFolder}
          />
        )}
        {creating && (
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
  onBack,
  onOpenFile,
}: {
  folderName: string;
  folder: MemoryFolder | undefined;
  onBack: () => void;
  onOpenFile: (path: string) => void;
}) => {
  const files = folder?.files ?? [];
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const client = useQueryClient();
  const { toast } = useToast();
  const remove = useMutation({
    mutationFn: () => api.deleteMemoryFolder(folderName),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["memories"] });
      onBack();
    },
    onError: (error) => {
      void client.invalidateQueries({ queryKey: ["memories"] });
      setDeleting(false);
      toast(error.message, "error");
    },
  });
  const previewTargets = files.slice(0, 20);
  const fileQueries = useQueries({
    queries: previewTargets.map((item) => ({
      queryKey: ["memory", item.path],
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
          {folder && (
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
        {creating && (
          <NewMemoryDialog
            folder={folderName}
            onCreated={onOpenFile}
            onClose={() => setCreating(false)}
          />
        )}
        <ConfirmDialog
          open={deleting}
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
                  <div className="mt-1 shrink-0 text-[11px] text-muted-foreground tabular-nums">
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
  const path = memoryPath(params.get("path"));
  const bootstrap = useBootstrap();
  const title = `我对${bootstrap.data?.owner.display_name ?? "你"}的了解`;
  const folderParam = params.get("folder");
  const fromFolder = params.get("from");

  const [draft, setDraft] = useState<{ path: string; version: number; content: string } | null>(
    null,
  );
  const editing = draft?.path === path ? draft : null;
  const [deleteTarget, setDeleteTarget] = useState<MemoryFile | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const tree = useQuery({ queryKey: ["memories"], queryFn: api.memoryTree });
  const fileQuery = useQuery({
    queryKey: ["memory", path ?? ""],
    queryFn: () => api.memoryFile(path!),
    enabled: Boolean(path),
  });
  const file = fileQuery.data?.path === path ? fileQuery.data : undefined;
  const diffRun = params.get("diff");
  const linkedRevision = diffRun
    ? file?.revisions.find((item) => item.source_run_id === diffRun)
    : undefined;
  const closeDiff = () => {
    if (!diffRun) return;
    const next = new URLSearchParams(params);
    next.delete("diff");
    setParams(next, { replace: true });
  };
  const dirty = Boolean(file && editing && editing.content !== memoryBody(file.content_md));
  const protectedFile = path === PROFILE_PATH || path === INDEX_PATH;
  const previous =
    protectedFile && editing
      ? (file?.revisions.filter((revision) => revision.prev_md !== null) ?? [])
      : [];

  useEffect(() => {
    setDraft(null);
    setDeleteTarget(null);
    setConflictOpen(false);
  }, [path]);

  const navigateHome = () => setParams({}, { replace: false });
  const navigateFolder = (name: string) => setParams({ folder: name }, { replace: false });
  const navigateFile = (nextPath: string, from?: string) => {
    if (from) setParams({ path: nextPath, from }, { replace: false });
    else setParams({ path: nextPath }, { replace: false });
  };

  const backTargetFolder = protectedFile ? "" : fromFolder || file?.folder;

  const navigateBackFromFile = () => {
    if (backTargetFolder) {
      setParams({ folder: backTargetFolder }, { replace: true });
    } else {
      setParams({}, { replace: true });
    }
  };

  const save = useMutation({
    mutationFn: (edit: NonNullable<typeof draft>) =>
      api.saveMemory(edit.path, edit.content, edit.version),
    onSuccess: async (result, edit) => {
      queryClient.setQueryData(["memory", result.file.path], result.file);
      setDraft((current) => (current === edit ? null : current));
      await queryClient.invalidateQueries({ queryKey: ["memories"] });
      toast("记忆已保存", "success");
    },
    onError: async (error, edit) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        if (editing === edit) setConflictOpen(true);
        await queryClient.invalidateQueries({ queryKey: ["memory", edit.path] });
        void queryClient.invalidateQueries({ queryKey: ["memories"] });
        return;
      }
      toast(error instanceof Error ? error.message : "保存失败", "error");
    },
  });

  const remove = useMutation({
    mutationFn: (target: MemoryFile) =>
      api.deleteMemory({ path: target.path, expected_version: target.version }),
    onSuccess: (_, target) => {
      setDeleteTarget(null);
      if (path === target.path) navigateBackFromFile();
      queryClient.removeQueries({ queryKey: ["memory", target.path] });
      toast("记忆文件已删除", "success");
    },
    onError: (error, target) => {
      setDeleteTarget(null);
      if (error instanceof ApiRequestError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: ["memory", target.path] });
        toast("文件已更新，未删除，请查看后重试", "error");
        return;
      }
      if (error instanceof ApiRequestError && error.status === 404) {
        if (path === target.path) navigateBackFromFile();
        queryClient.removeQueries({ queryKey: ["memory", target.path] });
      }
      toast(error.message, "error");
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["memories"] }),
  });

  useShortcut(
    "mod+s",
    () => {
      if (editing) save.mutate(editing);
    },
    {
      when: () => dirty && !save.isPending && !conflictOpen,
      allowInInput: true,
      description: "保存记忆",
    },
  );

  const folders = tree.data?.folders ?? [];

  if (!path && folderParam) {
    const activeFolder = memoryFolderNameSchema.safeParse(folderParam).success
      ? folders.find((f) => f.name === folderParam)
      : undefined;
    return (
      <MemoryFolderView
        key={folderParam}
        folderName={folderParam}
        folder={activeFolder}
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
                  {previous.length > 0 && (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        aria-label="恢复历史版本"
                        disabled={dirty || save.isPending || editing.version !== file.version}
                        className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
                      >
                        <History size={15} />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="max-h-[50vh] overflow-y-auto">
                        {previous.map((revision) => (
                          <DropdownMenuItem
                            key={revision.id}
                            onSelect={() =>
                              setDraft({ ...editing, content: memoryBody(revision.prev_md!) })
                            }
                          >
                            {formatDateTime(revision.created_at)} 更新前
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={save.isPending}
                    onClick={() => setDraft(null)}
                  >
                    <X size={13} /> 取消
                  </Button>
                  <Button
                    variant="brand"
                    size="sm"
                    disabled={!dirty || save.isPending}
                    onClick={() => save.mutate(editing)}
                  >
                    {save.isPending ? <Spinner /> : <Save size={13} />} 保存
                  </Button>
                </>
              ) : (
                <>
                  <MemoryHistory
                    key={file.path}
                    file={file}
                    linkedRevision={linkedRevision}
                    onCloseDiff={closeDiff}
                    formatContent={memoryBody}
                  />
                  <CircleIconButton
                    label="编辑记忆"
                    onClick={() =>
                      setDraft({
                        path: file.path,
                        version: file.version,
                        content: memoryBody(file.content_md),
                      })
                    }
                  >
                    <PenLine size={15} />
                  </CircleIconButton>
                  {!protectedFile && (
                    <CircleIconButton
                      label="删除文件"
                      destructive
                      onClick={() => setDeleteTarget(file)}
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
              {path === PROFILE_PATH
                ? title
                : path === INDEX_PATH
                  ? "记忆索引"
                  : file.title || shortPath(file.path)}
            </h1>
            {diffRun && !linkedRevision && !fileQuery.isFetching && (
              <p className="text-sm text-muted-foreground">最近版本中找不到这次变更</p>
            )}
            <div className="mt-1 text-[11px] text-muted-foreground tabular-nums">
              {file.path} · v{file.version} · {timeAgo(file.updated_at)}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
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
                value={editing.content}
                disabled={save.isPending}
                spellCheck={false}
                className="mt-4 min-h-[45vh] resize-y border-0 bg-transparent p-0 font-mono text-sm leading-6 shadow-none"
                onChange={(event) => setDraft({ ...editing, content: event.target.value })}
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

      <ConfirmDialog
        open={deleteTarget?.path === path}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (!protectedFile && deleteTarget?.path === path) remove.mutate(deleteTarget);
        }}
        title="删除这个记忆文件？"
        description={`「${deleteTarget?.title || path}」会从活记忆中移除。`}
        confirmLabel="删除"
        pending={remove.isPending}
      />

      <MemoryConflict
        open={conflictOpen}
        onClose={() => setConflictOpen(false)}
        onReload={() => setDraft(null)}
      />
    </div>
  );
};
