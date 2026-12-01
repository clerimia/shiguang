import type { Routine, Task, TaskSource } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, ListChecks, MessageSquarePlus, Plus, Repeat, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { EmptyState, Field, Modal, PageHeader, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { cn, firstLine, formatDateTime, sourceLabel, taskSummary, timeAgo } from "../lib/utils";

type Tab = "tasks" | "routines";
type CreateMode = "task" | "routine" | null;

const CRON_PRESETS = [
  { label: "每天 07:30", expr: "30 7 * * *" },
  { label: "每天 21:00", expr: "0 21 * * *" },
  { label: "工作日 09:00", expr: "0 9 * * 1-5" },
  { label: "每周一 10:00", expr: "0 10 * * 1" },
];

const SOURCE_FILTERS: Array<{ value: TaskSource | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "user_request", label: "你交代的" },
  { value: "agent_delegation", label: "助手拆解的" },
  { value: "routine_schedule", label: "周期跑的" },
  { value: "follow_up_timer", label: "闹钟唤醒的" },
];

const isActive = (task: Task): boolean =>
  task.status === "running" || task.status === "waiting_approval";

const routineSchedule = (routine: Routine): string =>
  routine.times.length > 0 ? `每天 ${routine.times.join("、")}` : (routine.crons[0] ?? "—");

const RoutineRuns = ({ routineId }: { routineId: string }) => {
  const { data } = useQuery({
    queryKey: ["routine", routineId],
    queryFn: () => api.routineDetail(routineId),
  });
  const runs = data?.runs ?? [];
  if (runs.length === 0) {
    return <p className="pt-1 text-[12px] text-muted-foreground/50">还没有运行记录。</p>;
  }
  return (
    <div className="space-y-1 pt-2">
      {runs.slice(0, 5).map((run) => (
        <Link
          key={run.task_id}
          to={`/tasks/${encodeURIComponent(run.task_id)}`}
          className="flex items-center gap-3 py-1 text-[12px] text-foreground/70 hover:text-foreground"
        >
          <span className="text-muted-foreground/50">{formatDateTime(run.started_at)}</span>
          <span className="min-w-0 flex-1 truncate">{run.summary}</span>
          {run.has_unseen_result && (
            <span className="size-1.5 shrink-0 rounded-full bg-warm" aria-label="有未读结果" />
          )}
          <StatusPill status={run.status} />
        </Link>
      ))}
    </div>
  );
};

export const TasksPage = () => {
  const [tab, setTab] = useState<Tab>("tasks");
  const [source, setSource] = useState<TaskSource | "all">("all");
  const [filter, setFilter] = useState<"all" | "active">("all");
  const [createMode, setCreateMode] = useState<CreateMode>(null);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskPrompt, setTaskPrompt] = useState("");
  const [routineTitle, setRoutineTitle] = useState("");
  const [routinePrompt, setRoutinePrompt] = useState("");
  const [routineCron, setRoutineCron] = useState(CRON_PRESETS[0]!.expr);
  const [deleteRoutineId, setDeleteRoutineId] = useState<string | null>(null);
  const [expandedRoutine, setExpandedRoutine] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();

  const tasks = useQuery({ queryKey: ["tasks"], queryFn: () => api.listTasks() });
  const routines = useQuery({ queryKey: ["routines"], queryFn: api.listRoutines });

  const createTask = useMutation({
    mutationFn: () =>
      api.createTask({
        title: taskTitle.trim(),
        prompt: taskPrompt.trim(),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (task) => {
      setCreateMode(null);
      setTaskTitle("");
      setTaskPrompt("");
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      navigate(`/tasks/${task.id}`);
    },
    onError: (error) => toast(error instanceof Error ? error.message : "创建失败", "error"),
  });

  const createRoutine = useMutation({
    mutationFn: () =>
      api.createRoutine({
        title: routineTitle.trim(),
        prompt: routinePrompt.trim(),
        cron_expr: routineCron.trim(),
      }),
    onSuccess: () => {
      setCreateMode(null);
      setRoutineTitle("");
      setRoutinePrompt("");
      void queryClient.invalidateQueries({ queryKey: ["routines"] });
      toast("定时任务已创建", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "创建失败", "error"),
  });

  const toggleRoutine = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.updateRoutine(id, { status: enabled ? "active" : "paused" }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["routines"] }),
    onError: (error) => toast(error instanceof Error ? error.message : "更新失败", "error"),
  });

  const deleteRoutine = useMutation({
    mutationFn: (id: string) => api.deleteRoutine(id),
    onSuccess: () => {
      setDeleteRoutineId(null);
      void queryClient.invalidateQueries({ queryKey: ["routines"] });
      toast("定时任务已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  const allTasks = tasks.data?.tasks ?? [];
  const shownTasks = allTasks.filter((task) => {
    if (filter === "active" && !isActive(task)) return false;
    if (source !== "all" && task.source !== source) return false;
    return true;
  });
  const activeCount = allTasks.filter(isActive).length;
  const unseenCount = allTasks.filter((task) => task.has_unseen_result).length;
  const allRoutines = routines.data?.routines ?? [];

  return (
    <div>
      <PageHeader
        title="事情"
        actions={
          <>
            <Button variant="secondary" onClick={() => navigate("/routines/setup")}>
              <MessageSquarePlus size={15} /> 用对话安排
            </Button>
            <Button
              variant="brand"
              onClick={() => setCreateMode(tab === "tasks" ? "task" : "routine")}
            >
              <Plus size={15} /> 新建
            </Button>
          </>
        }
      />

      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)}>
          <TabsList>
            <TabsTrigger value="tasks">事情</TabsTrigger>
            <TabsTrigger value="routines">定时任务</TabsTrigger>
          </TabsList>
        </Tabs>
        {tab === "tasks" && (
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <button
              type="button"
              className={cn(
                "text-muted-foreground transition-colors hover:text-foreground",
                filter === "all" && "text-foreground",
              )}
              onClick={() => setFilter("all")}
            >
              全部
            </button>
            <button
              type="button"
              className={cn(
                "text-muted-foreground transition-colors hover:text-foreground",
                filter === "active" && "text-foreground",
              )}
              onClick={() => setFilter("active")}
            >
              进行中{activeCount > 0 ? ` ${activeCount}` : ""}
            </button>
            {unseenCount > 0 && (
              <span className="inline-flex items-center gap-1.5 text-warm">
                <span className="size-1.5 rounded-full bg-warm" />
                {unseenCount} 条新结果
              </span>
            )}
          </div>
        )}
      </div>

      {tab === "tasks" && (
        <>
          <div className="mb-4 flex flex-wrap gap-1.5">
            {SOURCE_FILTERS.map((item) => (
              <button
                key={item.value}
                type="button"
                className={cn(
                  "rounded-full px-3 py-1 text-xs transition-colors",
                  source === item.value
                    ? "bg-white text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setSource(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {tasks.isPending && (
            <div className="flex justify-center py-16">
              <Spinner className="text-muted-foreground/50" />
            </div>
          )}
          {!tasks.isPending && shownTasks.length === 0 && (
            <EmptyState title={filter === "active" ? "没有进行中的事情" : "还没有事情"} />
          )}
          <div className="space-y-1">
            {shownTasks.map((task) => (
              <Link
                key={task.id}
                to={`/tasks/${encodeURIComponent(task.id)}`}
                className="group block py-4"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="flex min-w-0 items-start gap-3">
                    <ListChecks size={16} className="mt-0.5 shrink-0 text-muted-foreground/50" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h2 className="truncate text-[15px] font-semibold text-heading">
                          {task.title}
                        </h2>
                        {task.routine_id && (
                          <Repeat size={11} className="shrink-0 text-muted-foreground/40" />
                        )}
                        {task.has_unseen_result && (
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-warm"
                            aria-label="有未读结果"
                          />
                        )}
                      </div>
                      {taskSummary(task) && (
                        <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-muted-foreground">
                          {taskSummary(task)}
                        </p>
                      )}
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 text-[11px] text-muted-foreground/50">
                        <span>{sourceLabel(task.source)}</span>
                        <span>{timeAgo(task.updated_at)}</span>
                      </div>
                    </div>
                  </div>
                  <StatusPill status={task.status} className="shrink-0 pt-0.5" />
                </div>
              </Link>
            ))}
          </div>
        </>
      )}

      {tab === "routines" && (
        <>
          {routines.isPending && (
            <div className="flex justify-center py-16">
              <Spinner className="text-muted-foreground/50" />
            </div>
          )}
          {!routines.isPending && allRoutines.length === 0 && <EmptyState title="还没有定时任务" />}
          <div className="space-y-1">
            {allRoutines.map((routine) => (
              <div key={routine.id} className="group py-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex min-w-0 items-start gap-3">
                    <CalendarClock size={16} className="mt-0.5 shrink-0 text-muted-foreground/50" />
                    <div className="min-w-0">
                      <h2 className="truncate text-[15px] font-semibold text-heading">
                        {routine.title}
                      </h2>
                      <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-muted-foreground">
                        {firstLine(routine.prompt, 120)}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground/50">
                        <span>{routineSchedule(routine)}</span>
                        <span>
                          {routine.next_run_at ? formatDateTime(routine.next_run_at) : "—"}
                        </span>
                        <button
                          type="button"
                          className="underline-offset-2 hover:text-foreground hover:underline"
                          onClick={() =>
                            setExpandedRoutine((current) =>
                              current === routine.id ? null : routine.id,
                            )
                          }
                        >
                          运行记录
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 pt-0.5">
                    {routine.status === "ended" ? (
                      <span className="text-[11px] text-muted-foreground/50">已结束</span>
                    ) : (
                      <Switch
                        aria-label={routine.status === "active" ? "暂停定时任务" : "启用定时任务"}
                        checked={routine.status === "active"}
                        disabled={toggleRoutine.isPending}
                        onCheckedChange={(checked) =>
                          toggleRoutine.mutate({ id: routine.id, enabled: checked })
                        }
                      />
                    )}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="删除定时任务"
                      className="reveal text-muted-foreground hover:text-destructive"
                      onClick={() => setDeleteRoutineId(routine.id)}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </div>
                {expandedRoutine === routine.id && <RoutineRuns routineId={routine.id} />}
              </div>
            ))}
          </div>
        </>
      )}

      <Modal
        open={createMode === "task"}
        onClose={() => setCreateMode(null)}
        title="新建任务"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateMode(null)}>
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

      <Modal
        open={createMode === "routine"}
        onClose={() => setCreateMode(null)}
        title="新建定时任务"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateMode(null)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={
                !routineTitle.trim() ||
                !routinePrompt.trim() ||
                !routineCron.trim() ||
                createRoutine.isPending
              }
              onClick={() => createRoutine.mutate()}
            >
              {createRoutine.isPending ? <Spinner /> : null} 创建
            </Button>
          </>
        }
      >
        <Field label="名称">
          <Input
            value={routineTitle}
            maxLength={120}
            placeholder="每周回顾"
            onChange={(event) => setRoutineTitle(event.target.value)}
          />
        </Field>
        <Field label="每次醒来要做什么">
          <Textarea
            className="min-h-32 resize-y"
            value={routinePrompt}
            placeholder="回顾本周回廊与任务。"
            onChange={(event) => setRoutinePrompt(event.target.value)}
          />
        </Field>
        <Field label="运行节奏">
          <Input
            className="font-mono"
            value={routineCron}
            onChange={(event) => setRoutineCron(event.target.value)}
          />
        </Field>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {CRON_PRESETS.map((preset) => (
            <button
              key={preset.expr}
              type="button"
              className={cn(
                "rounded-full px-3 py-1 text-xs transition-colors",
                routineCron === preset.expr
                  ? "bg-white text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setRoutineCron(preset.expr)}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </Modal>

      <Modal
        open={deleteRoutineId !== null}
        onClose={() => setDeleteRoutineId(null)}
        title="删除这个定时任务？"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteRoutineId(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={deleteRoutine.isPending}
              onClick={() => {
                if (deleteRoutineId) deleteRoutine.mutate(deleteRoutineId);
              }}
            >
              {deleteRoutine.isPending ? <Spinner /> : null} 删除
            </Button>
          </>
        }
      >
        <p className="text-sm leading-6 text-foreground/70">删除后不会再自动运行。</p>
      </Modal>
    </div>
  );
};
