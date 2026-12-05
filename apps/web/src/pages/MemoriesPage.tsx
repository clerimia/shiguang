import type { MemoryFile, MemoryRevision } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Briefcase,
  Clock3,
  FileText,
  FolderOpen,
  GraduationCap,
  HeartPulse,
  History,
  Home,
  PenLine,
  Plane,
  Save,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { DiffView } from "../components/DiffView";
import { Markdown } from "../components/Markdown";
import { useToast } from "../components/toast";
import { EmptyState, Modal, PageHeader, Spinner } from "../components/ui";
import { ApiRequestError, api } from "../lib/api";
import { cn, formatDateTime, shortPath, timeAgo } from "../lib/utils";

const CORE_PATH = "MEMORY.md";
const PROTECTED_PATHS = new Set([CORE_PATH, "instructions/instructions.md"]);

const folderIcon = (name: string) => {
  const key = name.toLowerCase();
  if (/health|body|健康|身体/.test(key)) return HeartPulse;
  if (/work|design|项目|工作|设计/.test(key)) return Briefcase;
  if (/travel|trip|旅行|出行/.test(key)) return Plane;
  if (/learn|study|学习|spanish/.test(key)) return GraduationCap;
  if (/people|relation|关系|朋友/.test(key)) return Users;
  if (/life|home|生活|家/.test(key)) return Home;
  return FolderOpen;
};

const plainExcerpt = (value: string | undefined): string => {
  if (!value?.trim()) return "还没有形成稳定摘要";
  const plain = value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain || plain.includes("等待第一次整理") || plain.includes("尚未归纳")) {
    return "开始记录后，这里会形成你的稳定摘要";
  }
  return plain.length > 150 ? `${plain.slice(0, 150)}…` : plain;
};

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
  const coreMemory = useQuery({
    queryKey: ["memory", CORE_PATH],
    queryFn: () => api.memoryFile(CORE_PATH),
  });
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
  const memoryFolders = folders.filter((folder) => folder.name !== "instructions");

  return (
    <div>
      <PageHeader title="活记忆" />

      <section className="mb-5 rounded-[28px] border border-white/70 bg-white/68 p-5 shadow-soft backdrop-blur-xl">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-[11px] font-medium tracking-[0.12em] text-accent-foreground uppercase">
              我了解的你
            </div>
            <p className="mt-2 max-w-2xl text-[14px] leading-7 text-foreground/85">
              {plainExcerpt(coreMemory.data?.content_md)}
            </p>
          </div>
          {path !== CORE_PATH && (
            <Button variant="secondary" size="sm" onClick={() => selectPath(CORE_PATH)}>
              查看索引
            </Button>
          )}
        </div>
      </section>

      {memoryFolders.length > 0 && (
        <div className="mb-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {memoryFolders.map((folder) => {
            const Icon = folderIcon(folder.name);
            const firstPath = folder.files[0]?.path;
            const active = folder.files.some((item) => item.path === path);
            const latest = folder.files
              .map((item) => item.updated_at)
              .sort()
              .at(-1);
            return (
              <button
                key={folder.name}
                type="button"
                disabled={!firstPath}
                className={cn(
                  "rounded-[24px] border p-4 text-left shadow-soft backdrop-blur-xl transition-colors",
                  active
                    ? "border-brand/25 bg-brand-soft/75"
                    : "border-white/70 bg-white/58 hover:bg-white/82",
                )}
                onClick={() => firstPath && selectPath(firstPath)}
              >
                <div className="flex items-center gap-3">
                  <span className="flex size-10 items-center justify-center rounded-full bg-white/75 text-foreground/70">
                    <Icon size={16} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-semibold text-heading">
                      {folder.name}
                    </div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      {folder.files.length} 条{latest ? ` · ${timeAgo(latest)}` : ""}
                    </div>
                  </div>
                </div>
                <div className="mt-3 truncate text-[12px] text-muted-foreground">
                  {folder.files
                    .slice(0, 3)
                    .map((item) => item.title)
                    .join(" · ")}
                </div>
              </button>
            );
          })}
        </div>
      )}

      <div className="grid gap-5 md:grid-cols-[200px_minmax(0,1fr)]">
        <aside className="md:sticky md:top-20 md:self-start">
          <div className="space-y-1 rounded-[24px] border border-white/70 bg-white/52 p-2 shadow-soft backdrop-blur-xl">
            <button
              type="button"
              className={cn(
                "flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] transition-colors",
                path === CORE_PATH
                  ? "bg-white text-heading shadow-soft"
                  : "text-muted-foreground hover:bg-white/65 hover:text-foreground",
              )}
              onClick={() => selectPath(CORE_PATH)}
            >
              <BookOpen size={14} className="shrink-0 text-warm/70" />
              <span className="truncate">记忆索引</span>
            </button>

            {tree.isPending && (
              <div className="flex justify-center py-4">
                <Spinner className="text-muted-foreground/50" />
              </div>
            )}

            {folders.map((folder) => (
              <div key={folder.name} className="pt-3">
                <div className="px-3 pb-1 text-[11px] tracking-[0.12em] text-muted-foreground/50 uppercase">
                  {folder.name === "instructions" ? "行为准则" : folder.name}
                </div>
                {folder.files.map((item) => (
                  <button
                    key={item.path}
                    type="button"
                    className={cn(
                      "flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] transition-colors",
                      path === item.path
                        ? "bg-white text-heading shadow-soft"
                        : "text-muted-foreground hover:bg-white/65 hover:text-foreground",
                    )}
                    onClick={() => selectPath(item.path)}
                  >
                    <FileText size={13} className="shrink-0 text-muted-foreground/40" />
                    <span className="truncate">{item.title}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </aside>

        <section className="min-w-0 rounded-[28px] border border-white/70 bg-white/58 p-5 shadow-soft backdrop-blur-xl">
          {fileQuery.isPending && (
            <div className="flex justify-center py-24">
              <Spinner className="text-muted-foreground/50" />
            </div>
          )}

          {fileQuery.isError && (
            <EmptyState
              title="找不到这个记忆文件"
              action={
                <Button variant="secondary" size="sm" onClick={() => selectPath(CORE_PATH)}>
                  回到记忆索引
                </Button>
              }
            />
          )}

          {file && (
            <div>
              <header className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="truncate text-[18px] font-semibold text-heading">
                    {file.title || shortPath(file.path)}
                  </h2>
                  <div className="mt-1 text-[11px] text-muted-foreground/50">
                    {file.path} · v{file.version} · {timeAgo(file.updated_at)}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground/50">
                    <span>
                      来源{" "}
                      {file.source
                        ? `${file.source.actor}${file.source.run_id ? ` · ${file.source.run_id}` : ""}`
                        : "未知"}
                    </span>
                    <span>被 {file.references.length} 次运行引用</span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {editing ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setEditing(false);
                          setContent(file.content_md);
                        }}
                      >
                        <X size={13} /> 取消
                      </Button>
                      <Button
                        size="sm"
                        disabled={!dirty || save.isPending}
                        onClick={() => save.mutate()}
                      >
                        {save.isPending ? <Spinner /> : <Save size={13} />} 保存
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
                        <PenLine size={13} /> 编辑
                      </Button>
                      {!protectedFile && (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label="删除文件"
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => setDeleteOpen(true)}
                        >
                          <Trash2 size={14} />
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </header>

              <div className="mt-6">
                {editing ? (
                  <textarea
                    value={content}
                    spellCheck={false}
                    className="min-h-[46vh] w-full resize-y rounded-xl border border-input bg-white/70 px-4 py-3 font-mono text-sm leading-6 text-foreground outline-none focus-visible:border-ring/50 focus-visible:bg-white"
                    onChange={(event) => setContent(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        if (dirty && !save.isPending) save.mutate();
                      }
                    }}
                  />
                ) : (
                  <article className="min-h-40">
                    {file.content_md.trim() ? (
                      <Markdown content={file.content_md} />
                    ) : (
                      <p className="text-sm text-muted-foreground/50">空</p>
                    )}
                  </article>
                )}
              </div>

              {file.revisions.length > 0 && (
                <div className="mt-10">
                  <h3 className="mb-2 flex items-center gap-2 text-[11px] tracking-[0.14em] text-muted-foreground/50 uppercase">
                    <History size={12} /> 历史版本
                  </h3>
                  <div className="space-y-1">
                    {file.revisions.slice(0, 6).map((revision) => (
                      <button
                        key={revision.id}
                        type="button"
                        className="flex w-full items-center gap-2 py-2 text-left text-[12px] text-muted-foreground/60 transition-colors hover:text-foreground"
                        onClick={() => setDiffTarget({ path: file.path, revision })}
                      >
                        <Clock3 size={11} />
                        {formatDateTime(revision.created_at)}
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
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? <Spinner /> : null} 删除
            </Button>
          </>
        }
      >
        <p className="text-sm leading-6 text-foreground/70">
          「{file?.title || path}」会从活记忆中移除。
        </p>
      </Modal>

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
        <p className="text-sm leading-6 text-foreground/70">这次保存没有写入。</p>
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
