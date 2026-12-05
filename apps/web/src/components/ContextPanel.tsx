import type { Bootstrap, MemoryFileSummary, Task } from "@shiguang/shared";
import { useQuery } from "@tanstack/react-query";
import {
  Briefcase,
  FolderOpen,
  GraduationCap,
  HeartPulse,
  Home,
  ListChecks,
  MessageCircle,
  Plane,
  Telescope,
  Users,
} from "lucide-react";
import { useState, type ComponentType, type ReactNode } from "react";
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
  return plain.length > 180 ? `${plain.slice(0, 180)}…` : plain;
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
    .slice(0, 2)
    .map((file) => file.title)
    .join(" · ");

const taskTone = (task: Task): string => {
  if (task.status === "done") return "bg-success";
  if (task.status === "failed" || task.status === "cancelled") return "bg-destructive";
  if (task.status === "waiting_approval") return "bg-warning";
  return "bg-brand";
};

const PanelCard = ({ children, className }: { children: ReactNode; className?: string }) => (
  <section
    className={cn(
      "rounded-2xl border border-white/45 bg-white/62 p-4 shadow-soft backdrop-blur-xl",
      className,
    )}
  >
    {children}
  </section>
);

const TaskRow = ({ task }: { task: Task }) => (
  <Link
    to={`/tasks/${task.id}`}
    className="flex items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-white/55"
  >
    <span className={cn("size-2 shrink-0 rounded-full", taskTone(task))} />
    <span className="min-w-0 flex-1">
      <span className="block truncate text-[13px] font-medium text-foreground">{task.title}</span>
      <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
        {statusLabel(task.status)} · {timeAgo(task.updated_at)}
      </span>
    </span>
    <ListChecks size={14} className="shrink-0 text-muted-foreground/45" />
  </Link>
);

type PanelTab = "today" | "tasks" | "memory" | "companion";

export const ContextPanel = ({ bootstrap, online }: { bootstrap: Bootstrap; online: boolean }) => {
  const [tab, setTab] = useState<PanelTab>("today");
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
    .slice(0, 5);
  const recentDone = (tasks.data?.tasks ?? [])
    .filter((task) => task.status === "done" && task.has_unseen_result)
    .slice(0, 3);
  const todayItems = [...activeTasks, ...recentDone].slice(0, 5);

  const tabs: { id: PanelTab; label: string }[] = [
    { id: "today", label: "Today" },
    { id: "tasks", label: "任务" },
    { id: "memory", label: "记忆" },
    { id: "companion", label: companionName },
  ];

  return (
    <aside className="sticky top-3 hidden h-[calc(100dvh-24px)] min-w-0 lg:block">
      <div className="panel-sky flex h-full flex-col rounded-xl p-3 shadow-float">
        <div
          role="tablist"
          aria-label="上下文面板"
          className="flex shrink-0 items-center rounded-full border border-white/45 bg-white/42 p-1 backdrop-blur-xl"
        >
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={cn(
                "min-w-0 flex-1 truncate rounded-full px-2 py-1.5 text-[13px] transition-all",
                tab === item.id
                  ? "bg-white font-medium text-heading shadow-soft"
                  : "text-foreground/60 hover:bg-white/35 hover:text-foreground",
              )}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="mt-4 min-h-0 flex-1 overflow-y-auto pr-1">
          {tab === "today" && (
            <div className="space-y-3">
              <div className="px-2 pt-4 pb-2 text-center">
                <div className="text-[11px] tracking-[0.18em] text-foreground/45">
                  {new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric" })}
                </div>
                <h2 className="mt-1 text-[20px] font-medium text-heading">今天</h2>
              </div>
              <PanelCard>
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-[13px] font-medium text-heading">需要关注</h3>
                  <Link to="/tasks" className="text-[11px] text-accent-foreground hover:underline">
                    全部
                  </Link>
                </div>
                <div className="-mx-2">
                  {todayItems.map((task) => (
                    <TaskRow key={task.id} task={task} />
                  ))}
                  {!tasks.isPending && todayItems.length === 0 && (
                    <p className="px-2 py-4 text-[12px] text-muted-foreground">
                      此刻没有需要关注的事情
                    </p>
                  )}
                </div>
              </PanelCard>
              <PanelCard className="bg-white/46">
                <div className="text-[11px] font-medium tracking-[0.12em] text-accent-foreground uppercase">
                  我了解的你
                </div>
                <p className="mt-2 text-[13px] leading-6 text-foreground/82">
                  {memoryExcerpt(coreMemory.data?.content_md)}
                </p>
              </PanelCard>
            </div>
          )}

          {tab === "tasks" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between px-2 pt-2">
                <h2 className="text-[20px] font-medium text-heading">任务</h2>
                <Link to="/tasks" className="text-[12px] text-accent-foreground hover:underline">
                  打开任务页
                </Link>
              </div>
              <PanelCard>
                <div className="-mx-2">
                  {todayItems.map((task) => (
                    <TaskRow key={task.id} task={task} />
                  ))}
                  {!tasks.isPending && todayItems.length === 0 && (
                    <p className="px-2 py-4 text-[12px] text-muted-foreground">暂无运行中的事情</p>
                  )}
                </div>
              </PanelCard>
            </div>
          )}

          {tab === "memory" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between px-2 pt-2">
                <h2 className="text-[20px] font-medium text-heading">记忆</h2>
                <Link to="/memories" className="text-[12px] text-accent-foreground hover:underline">
                  打开记忆页
                </Link>
              </div>
              <PanelCard className="bg-white/72 p-5">
                <div className="text-[18px] font-medium text-heading">我了解的你</div>
                <div className="mt-1 text-[11px] text-muted-foreground">
                  {coreMemory.data?.updated_at
                    ? `更新于 ${timeAgo(coreMemory.data.updated_at)}`
                    : "等待整理"}
                </div>
                <p className="mt-4 border-t border-border/60 pt-4 text-[13px] leading-6 text-foreground/82">
                  {memoryExcerpt(coreMemory.data?.content_md)}
                </p>
              </PanelCard>
              <div className="grid grid-cols-2 gap-2">
                {folders.slice(0, 6).map((folder) => {
                  const Icon = folderIcon(folder.name);
                  return (
                    <Link
                      key={folder.name}
                      to={`/memories?path=${encodeURIComponent(folder.files[0]?.path ?? "MEMORY.md")}`}
                      className="rounded-2xl border border-white/40 bg-white/52 p-3 shadow-soft backdrop-blur-xl transition-colors hover:bg-white/78"
                    >
                      <span className="flex size-8 items-center justify-center rounded-full bg-white/70 text-foreground/68">
                        <Icon size={15} />
                      </span>
                      <span className="mt-3 block truncate text-[13px] font-medium text-foreground">
                        {folder.name}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                        {folder.files.length} 条 · {folderPreview(folder.files) || "空"}
                      </span>
                    </Link>
                  );
                })}
              </div>
              {!memoryTree.isPending && folders.length === 0 && (
                <PanelCard className="text-[12px] text-muted-foreground">
                  记忆会在使用中逐渐沉淀
                </PanelCard>
              )}
            </div>
          )}

          {tab === "companion" && (
            <div className="space-y-3">
              <PanelCard className="p-5 text-center">
                <Avatar className="mx-auto size-16 ring-4 ring-white/55">
                  <AvatarFallback className="text-xl">{companionName.slice(0, 1)}</AvatarFallback>
                </Avatar>
                <h2 className="mt-3 text-[20px] font-medium text-heading">{companionName}</h2>
                <div className="mt-1 flex items-center justify-center gap-1.5 text-[12px] text-muted-foreground">
                  <StatusDot online={online} />
                  {online ? "在线" : "离线"}
                </div>
              </PanelCard>
              <div className="grid grid-cols-2 gap-2">
                <Link
                  to="/chat"
                  className="rounded-2xl border border-white/40 bg-white/52 p-4 shadow-soft backdrop-blur-xl transition-colors hover:bg-white/78"
                >
                  <MessageCircle size={17} className="text-foreground/65" />
                  <div className="mt-3 text-[13px] font-medium text-foreground">继续聊聊</div>
                </Link>
                <Link
                  to="/inspector"
                  className="rounded-2xl border border-white/40 bg-white/52 p-4 shadow-soft backdrop-blur-xl transition-colors hover:bg-white/78"
                >
                  <Telescope size={17} className="text-foreground/65" />
                  <div className="mt-3 text-[13px] font-medium text-foreground">透明视界</div>
                </Link>
              </div>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
