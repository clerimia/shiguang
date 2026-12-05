import type { Bootstrap, MemoryFileSummary, Task } from "@shiguang/shared";
import { useQuery } from "@tanstack/react-query";
import {
  Briefcase,
  FolderOpen,
  GraduationCap,
  HeartPulse,
  Home,
  ListChecks,
  Plane,
  Users,
} from "lucide-react";
import type { ComponentType } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { cn, statusLabel, timeAgo } from "../lib/utils";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { StatusDot } from "./ui";

const stripMarkdown = (value: string): string =>
  value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const memoryExcerpt = (value: string | undefined): string => {
  if (!value?.trim()) return "还没有形成稳定摘要";
  const plain = stripMarkdown(value);
  if (!plain || plain.includes("等待第一次整理") || plain.includes("尚未归纳")) {
    return "开始记录后，这里会形成你的稳定摘要";
  }
  return plain.length > 120 ? `${plain.slice(0, 120)}…` : plain;
};

const folderIcon = (name: string): ComponentType<{ size?: number; className?: string }> => {
  const key = name.toLowerCase();
  if (/health|body|健康|身体/.test(key)) return HeartPulse;
  if (/work|design|项目|工作|设计/.test(key)) return Briefcase;
  if (/travel|trip|旅行|出行/.test(key)) return Plane;
  if (/learn|study|学习|spanish/.test(key)) return GraduationCap;
  if (/people|relation|关系|朋友/.test(key)) return Users;
  if (/life|home|生活|家/.test(key)) return Home;
  return FolderOpen;
};

const folderPreview = (files: MemoryFileSummary[]): string =>
  files
    .slice(0, 3)
    .map((file) => file.title)
    .join(" · ");

const taskTone = (task: Task): string => {
  if (task.status === "done") return "bg-success";
  if (task.status === "failed" || task.status === "cancelled") return "bg-destructive";
  if (task.status === "waiting_approval") return "bg-warning";
  return "bg-brand";
};

export const ContextPanel = ({ bootstrap, online }: { bootstrap: Bootstrap; online: boolean }) => {
  const memoryTree = useQuery({
    queryKey: ["memories"],
    queryFn: api.memoryTree,
    staleTime: 60_000,
  });
  const coreMemory = useQuery({
    queryKey: ["memory", "MEMORY.md"],
    queryFn: () => api.memoryFile("MEMORY.md"),
    staleTime: 60_000,
  });
  const tasks = useQuery({
    queryKey: ["tasks", "context"],
    queryFn: () => api.listTasks(),
    staleTime: 20_000,
  });

  const companionName = bootstrap.companion.name.trim() || "拾光";
  const folders = (memoryTree.data?.folders ?? []).filter(
    (folder) => folder.name !== "instructions",
  );
  const activeTasks = (tasks.data?.tasks ?? [])
    .filter((task) => task.status === "running" || task.status === "waiting_approval")
    .slice(0, 4);
  const recentDone = (tasks.data?.tasks ?? [])
    .filter((task) => task.status === "done" && task.has_unseen_result)
    .slice(0, 2);
  const todayItems = [...activeTasks, ...recentDone].slice(0, 4);

  return (
    <aside className="sticky top-16 hidden h-[calc(100dvh-4.5rem)] w-[300px] shrink-0 overflow-y-auto pb-8 lg:block">
      <div className="space-y-4 pr-1">
        <section className="rounded-[28px] border border-white/70 bg-white/72 p-5 shadow-soft backdrop-blur-xl">
          <div className="flex items-center gap-3">
            <Avatar className="size-10 ring-2 ring-white">
              <AvatarFallback className="text-sm">{companionName.slice(0, 1)}</AvatarFallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[15px] font-semibold text-heading">{companionName}</div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <StatusDot online={online} />
                {online ? "在线" : "离线"}
              </div>
            </div>
          </div>

          <Link
            to="/memories"
            className="mt-5 block rounded-3xl bg-brand-soft/70 p-4 transition-colors hover:bg-brand-soft"
          >
            <div className="text-[11px] font-medium tracking-[0.12em] text-accent-foreground uppercase">
              我了解的你
            </div>
            <p className="mt-2 text-[13px] leading-6 text-foreground/85">
              {memoryExcerpt(coreMemory.data?.content_md)}
            </p>
          </Link>
        </section>

        <section className="rounded-[28px] border border-white/70 bg-white/64 p-4 shadow-soft backdrop-blur-xl">
          <div className="mb-3 flex items-center justify-between px-1">
            <h2 className="text-[13px] font-semibold text-heading">记忆</h2>
            <Link to="/memories" className="text-[11px] text-accent-foreground hover:underline">
              全部
            </Link>
          </div>
          <div className="space-y-2">
            {folders.slice(0, 4).map((folder) => {
              const Icon = folderIcon(folder.name);
              return (
                <Link
                  key={folder.name}
                  to={`/memories?path=${encodeURIComponent(folder.files[0]?.path ?? "MEMORY.md")}`}
                  className="flex items-center gap-3 rounded-2xl bg-white/58 p-3 transition-colors hover:bg-white"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground/70">
                    <Icon size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-foreground">
                      {folder.name}
                    </span>
                    <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                      {folder.files.length} 条 · {folderPreview(folder.files) || "空"}
                    </span>
                  </span>
                </Link>
              );
            })}
            {!memoryTree.isPending && folders.length === 0 && (
              <div className="rounded-2xl bg-white/50 p-3 text-[12px] text-muted-foreground">
                记忆会在使用中逐渐沉淀
              </div>
            )}
          </div>
        </section>

        <section className="rounded-[28px] border border-white/70 bg-white/64 p-4 shadow-soft backdrop-blur-xl">
          <div className="mb-3 flex items-center justify-between px-1">
            <h2 className="text-[13px] font-semibold text-heading">今天</h2>
            <Link to="/tasks" className="text-[11px] text-accent-foreground hover:underline">
              事情
            </Link>
          </div>
          <div className="space-y-2">
            {todayItems.map((task) => (
              <Link
                key={task.id}
                to={`/tasks/${task.id}`}
                className="flex items-center gap-3 rounded-2xl bg-white/58 p-3 transition-colors hover:bg-white"
              >
                <span className={cn("size-2 shrink-0 rounded-full", taskTone(task))} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-foreground">
                    {task.title}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                    {statusLabel(task.status)} · {timeAgo(task.updated_at)}
                  </span>
                </span>
                <ListChecks size={14} className="shrink-0 text-muted-foreground/45" />
              </Link>
            ))}
            {!tasks.isPending && todayItems.length === 0 && (
              <div className="rounded-2xl bg-white/50 p-3 text-[12px] text-muted-foreground">
                此刻没有需要关注的事情
              </div>
            )}
          </div>
        </section>
      </div>
    </aside>
  );
};
