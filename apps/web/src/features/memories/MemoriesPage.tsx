import { ChevronLeft, History, PenLine, Save, Trash2, X } from "lucide-react";
import { useShortcut } from "@ui-sdk/react/shortcuts";

import { useSearchParams } from "react-router-dom";
import { memoryFolderNameSchema } from "@shiguang/shared";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import { Textarea } from "@/components/ui/textarea";
import { Markdown } from "@/components/Markdown";
import { MemoryConflict, MemoryHistory } from "./components/MemoryDialogs";

import { ConfirmDialog, EmptyState, Spinner } from "@/components/ui";

import { useBootstrap } from "@/lib/auth";

import { formatDateTime, shortPath, timeAgo } from "@/lib/utils";

import { PROFILE_PATH, INDEX_PATH, memoryBody, memoryPath } from "./memory-model";
import { CircleIconButton } from "./CircleIconButton";
import { MemoryHomeView, MemoryFolderView } from "./MemoryBrowser";
import { useMemoryEditor } from "./useMemoryEditor";
export const MemoriesPage = () => {
  const [params, setParams] = useSearchParams();
  const path = memoryPath(params.get("path"));
  const bootstrap = useBootstrap();
  const title = `我对${bootstrap.data?.owner.display_name ?? "你"}的了解`;
  const folderParam = params.get("folder");
  const fromFolder = params.get("from");

  const {
    tree,
    fileQuery,
    file,
    editing,
    setDraft,
    deleteTarget,
    setDeleteTarget,
    conflictOpen,
    setConflictOpen,
    save,
    remove,
  } = useMemoryEditor(path, navigateBackFromFile);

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

  const navigateHome = () => setParams({}, { replace: false });
  const navigateFolder = (name: string) => setParams({ folder: name }, { replace: false });
  const navigateFile = (nextPath: string, from?: string) => {
    if (from) setParams({ path: nextPath, from }, { replace: false });
    else setParams({ path: nextPath }, { replace: false });
  };

  const backTargetFolder = protectedFile ? "" : fromFolder || file?.folder;

  function navigateBackFromFile() {
    if (backTargetFolder) {
      setParams({ folder: backTargetFolder }, { replace: true });
    } else {
      setParams({}, { replace: true });
    }
  }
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
