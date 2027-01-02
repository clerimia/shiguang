import { memoriesApi } from "@/features/memories/api";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  ChevronLeft,
  FileUp,
  Folder,
  FolderPlus,
  MessageCircle,
  PenLine,
  Plus,
  Trash2,
} from "lucide-react";

import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { memoryFolderNameSchema, type MemoryFolder } from "@shiguang/shared";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

import { MemoryImportDialog } from "./components/MemoryImportDialog";
import { useToast } from "@/components/toast";
import { ConfirmDialog, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { ApiRequestError } from "@/lib/api";
import { useBootstrap } from "@/lib/auth";
import { emitChatDraft } from "@/features/chat/handoff";
import { useShellActions } from "@/lib/shell-actions";
import { shortPath, stripMarkdownPreview, timeAgo } from "@/lib/utils";
import { queryKeys } from "@/lib/query-keys";
import { PROFILE_PATH, INDEX_PATH, memoryBody } from "./memory-model";
import { CircleIconButton } from "./CircleIconButton";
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
        const result = await memoriesApi.saveMemory(path, body, 0);
        client.setQueryData(queryKeys.memory(path), result.file);
        return path;
      }
      if (!memoryFolderNameSchema.safeParse(value).success) throw new Error("文件夹名称不可用");
      await memoriesApi.createMemoryFolder({ name: value });
      return value;
    },
    onSuccess: async (value) => {
      await client.invalidateQueries({ queryKey: queryKeys.memories });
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
  const queryKey = queryKeys.memory(PROFILE_PATH);
  const profile = useQuery({ queryKey, queryFn: () => memoriesApi.memoryFile(PROFILE_PATH) });
  const [draft, setDraft] = useState<{ content: string; version: number } | null>(null);
  const client = useQueryClient();
  const { toast } = useToast();
  const save = useMutation({
    mutationFn: (edit: NonNullable<typeof draft>) =>
      memoriesApi.saveMemory(PROFILE_PATH, edit.content, edit.version),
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

export const MemoryHomeView = ({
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

export const MemoryFolderView = ({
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
    mutationFn: () => memoriesApi.deleteMemoryFolder(folderName),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.memories });
      onBack();
    },
    onError: (error) => {
      void client.invalidateQueries({ queryKey: queryKeys.memories });
      setDeleting(false);
      toast(error.message, "error");
    },
  });
  const previewTargets = files.slice(0, 20);
  const fileQueries = useQueries({
    queries: previewTargets.map((item) => ({
      queryKey: queryKeys.memory(item.path),
      queryFn: () => memoriesApi.memoryFile(item.path),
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
