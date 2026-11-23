import type { Task } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  CalendarClock,
  Clock3,
  ListChecks,
  Plus,
  Repeat,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useToast } from "../components/toast";
import { EmptyState, Field, Modal, PageHeader, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { cn, firstLine, formatDateTime, timeAgo } from "../lib/utils";

type Tab = "tasks" | "routines";
type CreateMode = "task" | "routine" | null;

const CRON_PRESETS = [
  { label: "每天 07:30", expr: "30 7 * * *" },
  { label: "每天 21:00", expr: "0 21 * * *" },
  { label: "工作日 09:00", expr: "0 9 * * 1-5" },
  { label: "每周一 10:00", expr: "0 10 * * 1" },
];

const isActive = (task: Task): boolean =>
  task.status === "running" || task.status === "waiting_approval";

export const TasksPage = () => {
  const [tab, setTab] = useState<Tab>("tasks");
  const [filter, setFilter] = useState<"all" | "active">("all");
  const [createMode, setCreateMode] = useState<CreateMode>(null);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskPrompt, setTaskPrompt] = useState("");
  const [routineTitle, setRoutineTitle] = useState("");
  const [routinePrompt, setRoutinePrompt] = useState("");
  const [routineCron, setRoutineCron] = useState(CRON_PRESETS[0]!.expr);
  const [deleteRoutineId, setDeleteRoutineId] = useState<string | null>(null);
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
      api.updateRoutine(id, { enabled }),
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
  const shownTasks = filter === "active" ? allTasks.filter(isActive) : allTasks;
  const activeCount = allTasks.filter(isActive).length;
  const allRoutines = routines.data?.routines ?? [];

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        eyebrow="Background Work"
        title="任务"
        description="长活、多步骤的事，以及需要定期发生的事，都在后台安静推进。"
        actions={
          <button
            type="button"
            className="btn-primary"
            onClick={() => setCreateMode(tab === "tasks" ? "task" : "routine")}
          >
            <Plus size={15} /> 新建{tab === "tasks" ? "任务" : "定时任务"}
          </button>
        }
      />

      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-full border border-line bg-paper-card/60 p-1">
          {(
            [
              ["tasks", "任务", activeCount],
              ["routines", "定时任务", allRoutines.length],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={cn(
                "rounded-full px-4 py-1.5 text-xs transition-colors",
                tab === key ? "bg-ink text-paper-card" : "text-ink-mute hover:text-ink",
              )}
            >
              {label}
              <span className="ml-1.5 opacity-60">{count}</span>
            </button>
          ))}
        </div>
        {tab === "tasks" && (
          <div className="flex items-center gap-1.5 text-[11px] text-ink-mute">
            <button
              type="button"
              className={cn(
                "rounded-full px-3 py-1",
                filter === "all" ? "bg-paper-deep text-ink" : "hover:text-ink",
              )}
              onClick={() => setFilter("all")}
            >
              全部
            </button>
            <button
              type="button"
              className={cn(
                "rounded-full px-3 py-1",
                filter === "active" ? "bg-paper-deep text-ink" : "hover:text-ink",
              )}
              onClick={() => setFilter("active")}
            >
              进行中 {activeCount > 0 ? activeCount : ""}
            </button>
          </div>
        )}
      </div>

      {tab === "tasks" && (
        <>
          {tasks.isPending && (
            <div className="flex justify-center py-16">
              <Spinner className="text-ink-faint" />
            </div>
          )}
          {!tasks.isPending && shownTasks.length === 0 && (
            <EmptyState
              icon={<ListChecks size={38} className="text-ink-faint" />}
              title={filter === "active" ? "没有进行中的任务" : "还没有任务"}
              description="需要多步完成的事，可以直接丢到这里；也可以在主对话里让拾光自己拆分。"
              action={
                <button type="button" className="btn-primary" onClick={() => setCreateMode("task")}>
                  <Plus size={15} /> 新建任务
                </button>
              }
            />
          )}
          <div className="space-y-3">
            {shownTasks.map((task) => (
              <Link
                key={task.id}
                to={`/tasks/${task.id}`}
                className="card group block p-4 transition-colors hover:border-line-strong"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-amber-wash text-amber">
                      <ListChecks size={16} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h3 className="font-display truncate text-base font-semibold text-ink">
                          {task.title}
                        </h3>
                        {task.routine_id && (
                          <span className="chip bg-paper-deep px-1.5 py-0.5 text-[10px] text-ink-mute">
                            <Repeat size={10} /> 例程
                          </span>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-xs leading-5 text-ink-mute">
                        {task.summary || "等待拾光整理摘要…"}
                      </p>
                      <div className="mt-2 flex items-center gap-3 text-[10px] text-ink-faint">
                        <span className="inline-flex items-center gap-1">
                          <Clock3 size={10} /> 更新于 {timeAgo(task.updated_at)}
                        </span>
                        <span>{formatDateTime(task.created_at)}</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <StatusPill status={task.status} />
                    <ArrowUpRight
                      size={15}
                      className="text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                    />
                  </div>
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
              <Spinner className="text-ink-faint" />
            </div>
          )}
          {!routines.isPending && allRoutines.length === 0 && (
            <EmptyState
              icon={<CalendarClock size={38} className="text-ink-faint" />}
              title="还没有定时任务"
              description="让某件事按固定节奏发生，比如每周五回顾一次这周的记录。"
              action={
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => setCreateMode("routine")}
                >
                  <Plus size={15} /> 新建定时任务
                </button>
              }
            />
          )}
          <div className="space-y-3">
            {allRoutines.map((routine) => (
              <div key={routine.id} className="card p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="font-display truncate text-base font-semibold text-ink">
                        {routine.title}
                      </h3>
                      <span
                        className={cn(
                          "chip px-1.5 py-0.5 text-[10px]",
                          routine.enabled
                            ? "bg-moss-wash text-moss"
                            : "bg-paper-deep text-ink-mute",
                        )}
                      >
                        {routine.enabled ? "已启用" : "已暂停"}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-xs leading-5 text-ink-mute">
                      {firstLine(routine.prompt, 120)}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-3 text-[10px] text-ink-faint">
                      <code className="rounded bg-paper-deep px-1.5 py-0.5 text-ink-mute">
                        {routine.cron_expr}
                      </code>
                      <span>
                        下次运行：
                        {routine.next_run_at ? formatDateTime(routine.next_run_at) : "—"}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      className="btn-ghost px-2.5 py-1 text-[11px]"
                      disabled={toggleRoutine.isPending}
                      onClick={() =>
                        toggleRoutine.mutate({ id: routine.id, enabled: !routine.enabled })
                      }
                    >
                      {routine.enabled ? "暂停" : "启用"}
                    </button>
                    <button
                      type="button"
                      aria-label="删除定时任务"
                      className="rounded-full p-1.5 text-ink-faint transition-colors hover:bg-[#f5e2dc] hover:text-clay"
                      onClick={() => setDeleteRoutineId(routine.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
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
            <button type="button" className="btn-ghost" onClick={() => setCreateMode(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={!taskTitle.trim() || !taskPrompt.trim() || createTask.isPending}
              onClick={() => createTask.mutate()}
            >
              {createTask.isPending ? <Spinner /> : null} 交给拾光
            </button>
          </>
        }
      >
        <Field label="任务标题" hint="短一点，方便以后在列表里认出来。">
          <input
            className="input"
            value={taskTitle}
            maxLength={120}
            placeholder="例如：调研三款个人知识库工具"
            onChange={(event) => setTaskTitle(event.target.value)}
          />
        </Field>
        <Field label="要做到什么" hint="背景、目标、限制都可以写。拾光会自己拆步骤并持续汇报。">
          <textarea
            className="input min-h-40 resize-y"
            value={taskPrompt}
            placeholder="我想要…，重点看…，最好在…之前有结论。"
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
            <button type="button" className="btn-ghost" onClick={() => setCreateMode(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={
                !routineTitle.trim() ||
                !routinePrompt.trim() ||
                !routineCron.trim() ||
                createRoutine.isPending
              }
              onClick={() => createRoutine.mutate()}
            >
              {createRoutine.isPending ? <Spinner /> : null} 创建
            </button>
          </>
        }
      >
        <Field label="名称">
          <input
            className="input"
            value={routineTitle}
            maxLength={120}
            placeholder="例如：每周回顾"
            onChange={(event) => setRoutineTitle(event.target.value)}
          />
        </Field>
        <Field label="每次醒来要做什么" hint="无事可做时，拾光可以选择保持静默。">
          <textarea
            className="input min-h-32 resize-y"
            value={routinePrompt}
            placeholder="回顾本周回廊与任务，整理出值得继续推进的三件事。"
            onChange={(event) => setRoutinePrompt(event.target.value)}
          />
        </Field>
        <Field label="运行节奏" hint="使用标准 cron（服务器时区，默认 Asia/Shanghai）。">
          <input
            className="input font-mono"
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
                "rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                routineCron === preset.expr
                  ? "border-amber bg-amber-wash text-amber"
                  : "border-line text-ink-mute hover:text-ink",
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
            <button type="button" className="btn-ghost" onClick={() => setDeleteRoutineId(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn-amber"
              disabled={deleteRoutine.isPending}
              onClick={() => {
                if (deleteRoutineId) deleteRoutine.mutate(deleteRoutineId);
              }}
            >
              {deleteRoutine.isPending ? <Spinner /> : null} 删除
            </button>
          </>
        }
      >
        <p className="text-sm leading-6 text-ink-soft">
          删除后它不会再自动醒来。已经产生的任务与记录会保留。
        </p>
      </Modal>
    </div>
  );
};
