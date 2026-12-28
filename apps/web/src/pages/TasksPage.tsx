import type { Task } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookHeart,
  ChevronLeft,
  ChevronRight,
  Clock,
  ListChecks,
  Pencil,
  Plus,
  Repeat,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { BotAvatar } from "../components/BotAvatar";
import { EmptyState, Field, Modal, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { emitChatDraft } from "../lib/handoff";
import { useShellActions } from "../lib/shell-actions";
import {
  cn,
  formatCompanionSince,
  formatDateTime,
  groupByTimeBucket,
  stripMarkdownPreview,
  timeAgo,
} from "../lib/utils";

type SubTab = "activity" | "routines" | "diary";

const RECOMMENDED_ROUTINES = [
  {
    title: "晨间简报汇总",
    prompt: "每天早上 8:00 汇总昨日拾光与待办",
  },
  {
    title: "每周复盘",
    prompt: "每周五 18:00 总结本周任务进展与记忆变化",
  },
  {
    title: "工作日聚焦提醒",
    prompt: "工作日早上 9:00 提醒我梳理今日重点",
  },
];

const WEEKDAY_SHORT = new Intl.DateTimeFormat("zh-CN", { weekday: "short" });

const diaryCalendarParts = (dateStr: string): { weekday: string; day: string } => {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return { weekday: "—", day: dateStr };
  const date = new Date(y, m - 1, d);
  return {
    weekday: WEEKDAY_SHORT.format(date),
    day: String(d),
  };
};

const isActive = (task: Task): boolean =>
  task.status === "running" || task.status === "waiting" || task.status === "queued";

const routineSchedule = (task: Task): string => {
  const schedule = task.schedule;
  if (schedule) {
    if (schedule.times.length > 0) return `每天 ${schedule.times.join("、")}`;
    if (schedule.crons[0]) return schedule.crons[0];
  }
  const trigger = task.triggers[0];
  if (trigger?.cron_expr) return trigger.cron_expr;
  if (trigger?.fire_at) return formatDateTime(trigger.fire_at);
  return "—";
};

const parseSubTab = (value: string | null, fallback: SubTab): SubTab =>
  value === "activity" || value === "routines" || value === "diary" ? value : fallback;

const TaskRow = ({ task }: { task: Task }) => (
  <Link
    to={`/tasks/${encodeURIComponent(task.id)}`}
    className="group flex items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-white"
  >
    <div className="flex min-w-0 items-center gap-2.5">
      <ListChecks size={16} className="shrink-0 text-muted-foreground" />
      <span className="truncate text-[14px] leading-5 font-medium text-heading">{task.title}</span>
      {(task.kind === "routine" || task.is_system) && (
        <Repeat size={11} className="shrink-0 text-muted-foreground" />
      )}
      {task.has_unseen_result && (
        <span className="size-1.5 shrink-0 rounded-full bg-warm" aria-label="有未读结果" />
      )}
    </div>
    <div className="flex shrink-0 items-center gap-2">
      {isActive(task) ? (
        <StatusPill status={task.status} />
      ) : (
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {timeAgo(task.updated_at)}
        </span>
      )}
      <ChevronRight
        size={15}
        className="text-muted-foreground/60 transition-transform group-hover:translate-x-0.5"
      />
    </div>
  </Link>
);

export const TasksPage = ({ defaultTab = "activity" }: { defaultTab?: SubTab }) => {
  const [params, setParams] = useSearchParams();
  const subTab = parseSubTab(params.get("tab"), defaultTab);
  const [filter, setFilter] = useState<"all" | "active" | "waiting">("all");
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskPrompt, setTaskPrompt] = useState("");

  const bootstrap = useBootstrap();
  const shell = useShellActions();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();

  useEffect(() => {
    if (params.get("new") === "task") {
      setCreateTaskOpen(true);
      const next = new URLSearchParams(params);
      next.delete("new");
      setParams(next, { replace: true });
    }
  }, [params, setParams]);

  const tasks = useQuery({
    queryKey: ["tasks"],
    queryFn: () => api.listTasks(),
  });
  const diaries = useQuery({
    queryKey: ["diaries"],
    queryFn: api.diaries,
    enabled: subTab === "diary",
  });

  const createTask = useMutation({
    mutationFn: () =>
      api.createTask({
        kind: "one_off",
        title: taskTitle.trim(),
        prompt: taskPrompt.trim(),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (task) => {
      setCreateTaskOpen(false);
      setTaskTitle("");
      setTaskPrompt("");
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      navigate(`/tasks/${encodeURIComponent(task.id)}`);
    },
    onError: (error) => toast(error instanceof Error ? error.message : "创建失败", "error"),
  });

  const companionName = bootstrap.data?.bot.name.trim() || "拾光";
  const companionCreatedAt = bootstrap.data?.bot.created_at;

  const allTasks = tasks.data?.tasks ?? [];
  const waitingTasks = allTasks.filter((t) => t.status === "waiting");
  const activeCount = allTasks.filter(isActive).length;
  const shownTasks =
    filter === "waiting"
      ? waitingTasks
      : filter === "active"
        ? allTasks.filter(isActive)
        : allTasks;
  const nonWaitingShown =
    filter === "all" ? shownTasks.filter((t) => t.status !== "waiting") : shownTasks;
  const taskGroups = groupByTimeBucket(nonWaitingShown, (task) => task.updated_at);

  const allRoutines = allTasks.filter((t) => t.kind === "routine" || t.is_system);
  const systemRoutines = allRoutines.filter((r) => r.is_system);
  const userRoutines = allRoutines.filter((r) => !r.is_system);
  const activeRoutines = userRoutines.filter((r) => r.schedule?.status === "active");
  const pausedRoutines = userRoutines.filter((r) => r.schedule?.status !== "active");

  const startRoutineDraft = (prompt?: string) => {
    emitChatDraft(prompt ? `帮我安排定时任务：${prompt}` : "帮我安排一个定时任务：");
    if (!shell?.isDesktop) navigate("/chat?draft=1");
  };

  const diaryItems = diaries.data?.items ?? [];

  const setSubTab = (next: SubTab) => {
    setParams(next === "activity" ? {} : { tab: next }, { replace: true });
  };

  return (
    <div className="scroll-pad-nav relative h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col">
        {!shell?.isDesktop && (
          <div className="flex items-center pt-1">
            <button
              type="button"
              aria-label="返回聊天"
              onClick={() => navigate("/chat")}
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <ChevronLeft size={17} />
            </button>
          </div>
        )}

        <section className="flex flex-col items-center pt-2 pb-5 text-center">
          <div className="relative flex size-[72px] items-center justify-center rounded-full border border-glass-border bg-white shadow-md">
            <BotAvatar
              avatar={bootstrap.data?.bot.avatar}
              avatarUrl={bootstrap.data?.bot.avatar_url}
              name={companionName}
              size={70}
            />
            <button
              type="button"
              aria-label="编辑助手资料"
              onClick={() => {
                shell?.openRightPanel();
                navigate("/settings?section=general");
              }}
              className="absolute -right-0.5 -bottom-0.5 flex size-6 items-center justify-center rounded-full border border-glass-border bg-white text-foreground shadow-soft transition-colors hover:bg-secondary"
            >
              <Pencil size={11} />
            </button>
          </div>
          <h1 className="mt-3 text-[20px] leading-7 font-medium tracking-[-0.02em] text-heading">
            {companionName}
          </h1>
          {companionCreatedAt && (
            <p className="mt-0.5 text-[12px] text-muted-foreground tabular-nums">
              从 {formatCompanionSince(companionCreatedAt)}起陪伴
            </p>
          )}
        </section>

        <div className="mb-5">
          <SegmentedControl
            variant="pill"
            value={subTab}
            onValueChange={(value) => {
              if (value) setSubTab(value as SubTab);
            }}
          >
            <SegmentedControlItem value="activity">动态</SegmentedControlItem>
            <SegmentedControlItem value="routines">定时</SegmentedControlItem>
            <SegmentedControlItem value="diary">日记</SegmentedControlItem>
          </SegmentedControl>
        </div>

        {subTab === "activity" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  className={cn(
                    "text-muted-foreground transition-colors hover:text-foreground",
                    filter === "all" && "font-medium text-heading",
                  )}
                  onClick={() => setFilter("all")}
                >
                  全部
                </button>
                <button
                  type="button"
                  className={cn(
                    "text-muted-foreground tabular-nums transition-colors hover:text-foreground",
                    filter === "active" && "font-medium text-heading",
                  )}
                  onClick={() => setFilter("active")}
                >
                  进行中{activeCount > 0 ? ` ${activeCount}` : ""}
                </button>
                {waitingTasks.length > 0 && (
                  <button
                    type="button"
                    className={cn(
                      "inline-flex items-center gap-1.5 text-warning tabular-nums transition-colors",
                      filter === "waiting" && "font-medium",
                    )}
                    onClick={() => setFilter("waiting")}
                  >
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                    待确认 {waitingTasks.length}
                  </button>
                )}
              </div>
              <Button variant="secondary" size="sm" onClick={() => setCreateTaskOpen(true)}>
                <Plus size={14} /> 新建任务
              </Button>
            </div>

            {tasks.isPending && (
              <div className="flex justify-center py-16">
                <Spinner className="text-muted-foreground/50" />
              </div>
            )}

            {!tasks.isPending && shownTasks.length === 0 && (
              <EmptyState
                title={
                  filter === "waiting"
                    ? "没有待确认事项"
                    : filter === "active"
                      ? "没有进行中的事情"
                      : "暂无任务"
                }
              />
            )}

            {filter === "all" && waitingTasks.length > 0 && (
              <section>
                <h2 className="mb-2 flex items-center gap-1.5 pl-1 text-[12px] font-medium text-warning">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                  待确认
                </h2>
                <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/85 shadow-lg">
                  {waitingTasks.map((task) => (
                    <TaskRow key={task.id} task={task} />
                  ))}
                </div>
              </section>
            )}

            {taskGroups.map((group) => (
              <section key={group.key}>
                <h2 className="mb-2 pl-1 text-[12px] font-medium text-muted-foreground">
                  {group.label}
                </h2>
                <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/85 shadow-lg">
                  {group.items.map((task) => (
                    <TaskRow key={task.id} task={task} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}

        {subTab === "routines" && (
          <div className="space-y-5 pb-12">
            {tasks.isPending && (
              <div className="flex justify-center py-14">
                <Spinner className="text-muted-foreground/50" />
              </div>
            )}

            {activeRoutines.length > 0 && (
              <section>
                <h2 className="mb-2 pl-1 text-[12px] font-medium text-muted-foreground">已启用</h2>
                <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/85 shadow-lg">
                  {activeRoutines.map((routine) => (
                    <Link
                      key={routine.id}
                      to={`/routines/${encodeURIComponent(routine.id)}`}
                      className="group flex items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-white"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Clock size={16} className="shrink-0 text-muted-foreground" />
                        <span className="truncate text-[14px] font-medium text-heading">
                          {routine.title}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 text-[12px] text-muted-foreground tabular-nums">
                        <span>{routineSchedule(routine)}</span>
                        <ChevronRight
                          size={15}
                          className="text-muted-foreground/60 transition-transform group-hover:translate-x-0.5"
                        />
                      </span>
                    </Link>
                  ))}
                </div>
              </section>
            )}

            {systemRoutines.length > 0 && (
              <section>
                <h2 className="mb-2 pl-1 text-[12px] font-medium text-muted-foreground">
                  系统节律
                </h2>
                <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/85 shadow-lg">
                  {systemRoutines.map((routine) => (
                    <Link
                      key={routine.id}
                      to={`/routines/${encodeURIComponent(routine.id)}`}
                      className="group flex items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-white"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Clock size={16} className="shrink-0 text-muted-foreground" />
                        <span className="truncate text-[14px] font-medium text-heading">
                          {routine.title}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 text-[12px] text-muted-foreground tabular-nums">
                        <span>{routineSchedule(routine)}</span>
                        <ChevronRight
                          size={15}
                          className="text-muted-foreground/60 transition-transform group-hover:translate-x-0.5"
                        />
                      </span>
                    </Link>
                  ))}
                </div>
              </section>
            )}

            <section>
              <h2 className="mb-2 pl-1 text-[12px] font-medium text-muted-foreground">为你推荐</h2>
              <div className="space-y-2">
                {RECOMMENDED_ROUTINES.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    onClick={() => startRoutineDraft(item.prompt)}
                    className="flex w-full items-center justify-between gap-3 rounded-[16px] bg-white/80 px-4 py-3 text-left shadow-soft transition-colors hover:bg-white"
                  >
                    <span className="truncate text-[14px] font-medium text-heading">
                      {item.title}
                    </span>
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-secondary/70 text-foreground">
                      <Plus size={14} />
                    </span>
                  </button>
                ))}
              </div>
            </section>

            {pausedRoutines.length > 0 && (
              <section>
                <h2 className="mb-2 pl-1 text-[12px] font-medium text-muted-foreground">已暂停</h2>
                <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/75 shadow-lg">
                  {pausedRoutines.map((routine) => (
                    <Link
                      key={routine.id}
                      to={`/routines/${encodeURIComponent(routine.id)}`}
                      className="group flex items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-white"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Clock size={16} className="shrink-0 text-muted-foreground/60" />
                        <span className="truncate text-[14px] font-medium text-foreground/80">
                          {routine.title}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 text-[12px] text-muted-foreground tabular-nums">
                        <span>
                          {routine.schedule?.status === "ended"
                            ? "已结束"
                            : routineSchedule(routine)}
                        </span>
                        <ChevronRight
                          size={15}
                          className="text-muted-foreground/60 transition-transform group-hover:translate-x-0.5"
                        />
                      </span>
                    </Link>
                  ))}
                </div>
              </section>
            )}

            <div className="flex justify-center pt-2">
              <Button
                variant="brand"
                className="rounded-full px-5 shadow-float"
                onClick={() => startRoutineDraft()}
              >
                <Plus size={15} /> 新建定时任务
              </Button>
            </div>
          </div>
        )}

        {subTab === "diary" && (
          <div className="space-y-3 pb-12">
            {diaries.isPending && (
              <div className="flex justify-center py-14">
                <Spinner className="text-muted-foreground/50" />
              </div>
            )}

            {!diaries.isPending && diaryItems.length === 0 && (
              <EmptyState icon={<BookHeart size={26} />} title="暂无日记" className="py-12" />
            )}

            {diaryItems.map((diary) => {
              const cal = diaryCalendarParts(diary.date);
              return (
                <Link
                  key={diary.date}
                  to={`/diaries/${encodeURIComponent(diary.date)}`}
                  className="flex items-start gap-3.5 rounded-[20px] bg-white/85 p-4 shadow-lg transition-colors hover:bg-white"
                >
                  <div className="w-11 shrink-0 overflow-hidden rounded-xl border border-border bg-white text-center shadow-soft">
                    <div className="bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {cal.weekday}
                    </div>
                    <div className="py-1 text-[16px] leading-5 font-medium text-heading tabular-nums">
                      {cal.day}
                    </div>
                  </div>
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate text-[15px] leading-6 font-medium text-heading">
                      {diary.title}
                    </h2>
                    <p className="mt-1 line-clamp-4 text-[13px] leading-5 whitespace-pre-line text-foreground/75">
                      {stripMarkdownPreview(diary.content_md, 200)}
                    </p>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        open={createTaskOpen}
        onClose={() => setCreateTaskOpen(false)}
        title="新建任务"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateTaskOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!taskTitle.trim() || !taskPrompt.trim() || createTask.isPending}
              onClick={() => createTask.mutate()}
            >
              {createTask.isPending ? <Spinner /> : null} 创建
            </Button>
          </>
        }
      >
        <Field label="标题">
          <Input
            value={taskTitle}
            maxLength={120}
            placeholder="调研三款个人知识库工具"
            onChange={(event) => setTaskTitle(event.target.value)}
          />
        </Field>
        <Field label="要做什么">
          <Textarea
            className="min-h-40 resize-y"
            value={taskPrompt}
            placeholder="调研三款工具的价格与导出能力。"
            onChange={(event) => setTaskPrompt(event.target.value)}
          />
        </Field>
      </Modal>
    </div>
  );
};
