import { queryKeys } from "@/lib/query-keys";
import { tasksApi } from "@/features/tasks";
import type { ArtifactRef, Channel, Task, TaskEffort } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Clock, PenLine, Play } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { ConfirmDialog, Field, Modal, Spinner, StatusPill } from "../components/ui";

import { artifactPath } from "@/features/artifacts";
import { dedupeArtifactRefs } from "@/features/chat";
import { cn, formatDateTime } from "../lib/utils";

const CRON_PRESETS = [
  { label: "每天 07:30", expr: "30 7 * * *" },
  { label: "每天 21:00", expr: "0 21 * * *" },
  { label: "工作日 09:00", expr: "0 9 * * 1-5" },
  { label: "每周一 10:00", expr: "0 10 * * 1" },
];

const EFFORT_OPTIONS: Array<{ value: TaskEffort; label: string }> = [
  { value: "low", label: "低" },
  { value: "medium", label: "标准" },
  { value: "high", label: "高" },
];

const CHANNEL_OPTIONS: Array<{ value: Channel; label: string }> = [
  { value: "web", label: "Web" },
  { value: "feishu", label: "飞书" },
];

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

export const RoutineDetailPage = () => {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [editingPrompt, setEditingPrompt] = useState(false);
  const [promptDraft, setPromptDraft] = useState("");
  const [cronModalOpen, setCronModalOpen] = useState(false);
  const [cronDraft, setCronDraft] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);

  const detail = useQuery({
    queryKey: queryKeys.task(id),
    queryFn: () => tasksApi.taskDetail(id),
    enabled: Boolean(id),
  });

  const task = detail.data?.task;
  const runs = detail.data?.runs ?? [];
  const runArtifactRefs = (run: (typeof runs)[number]): ArtifactRef[] =>
    dedupeArtifactRefs(run.artifact_refs ?? []);

  useEffect(() => {
    if (!task) return;
    if (!editingPrompt) setPromptDraft(task.prompt);
    if (!cronModalOpen) {
      setCronDraft(task.schedule?.crons[0] ?? task.triggers[0]?.cron_expr ?? "0 9 * * *");
    }
  }, [task, editingPrompt, cronModalOpen]);

  const update = useMutation({
    mutationFn: (payload: {
      schedule_status?: "active" | "paused";
      prompt?: string;
      crons?: string[];
      target_channel?: Channel;
      effort?: TaskEffort;
    }) => tasksApi.updateTask(id, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.task(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "更新失败", "error"),
  });

  const runNow = useMutation({
    mutationFn: () => tasksApi.runTask(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.task(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      toast("已触发运行", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "运行失败", "error"),
  });

  const remove = useMutation({
    mutationFn: () => tasksApi.deleteTask(id),
    onSuccess: async () => {
      setDeleteOpen(false);
      await queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      toast("定时任务已删除", "success");
      navigate("/tasks?tab=routines", { replace: true });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  if (detail.isPending) {
    return (
      <div className="flex h-full items-center justify-center py-20">
        <Spinner className="text-muted-foreground/50" />
      </div>
    );
  }

  if (detail.isError || !task) {
    return (
      <div className="h-full overflow-y-auto px-4 py-20 text-center md:px-5">
        <h1 className="text-lg font-medium text-heading">定时任务不存在</h1>
        <Link
          to="/tasks?tab=routines"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
        >
          返回定时列表
        </Link>
      </div>
    );
  }

  const scheduleStatus = task.schedule?.status ?? "paused";

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col space-y-5">
        <header className="flex items-center justify-between">
          <Link
            to="/tasks?tab=routines"
            aria-label="返回"
            className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
          >
            <ChevronLeft size={17} />
          </Link>
          <Button
            variant="secondary"
            size="sm"
            disabled={runNow.isPending}
            onClick={() => runNow.mutate()}
          >
            {runNow.isPending ? <Spinner /> : <Play size={13} />} 立即运行
          </Button>
        </header>

        <section className="flex flex-col items-center pb-1 text-center">
          <span className="flex size-12 items-center justify-center rounded-2xl bg-white/85 text-heading shadow-soft">
            <Clock size={22} />
          </span>
          <h1 className="mt-3 text-[18px] leading-7 font-medium text-heading">{task.title}</h1>
        </section>

        <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/85 shadow-lg">
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <span className="text-[14px] text-heading">状态</span>
            {scheduleStatus === "ended" ? (
              <span className="text-[13px] text-muted-foreground">已结束</span>
            ) : (
              <Switch
                aria-label={scheduleStatus === "active" ? "暂停定时任务" : "启用定时任务"}
                checked={scheduleStatus === "active"}
                disabled={update.isPending}
                onCheckedChange={(checked) =>
                  update.mutate({ schedule_status: checked ? "active" : "paused" })
                }
              />
            )}
          </div>
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <span className="text-[14px] text-heading">执行时间</span>
            <button
              type="button"
              onClick={() => setCronModalOpen(true)}
              className="flex items-center gap-1.5 text-[13px] text-muted-foreground tabular-nums transition-colors hover:text-heading"
            >
              <span>{routineSchedule(task)}</span>
              <ChevronRight size={15} />
            </button>
          </div>
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <span className="text-[14px] text-heading">推送通道</span>
            <RadioChipGroup
              aria-label="推送通道"
              value={task.target_channel}
              options={CHANNEL_OPTIONS}
              onChange={(next) => {
                if (next) update.mutate({ target_channel: next });
              }}
            />
          </div>
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <span className="text-[14px] text-heading">强度</span>
            <RadioChipGroup
              aria-label="强度"
              value={task.effort}
              options={EFFORT_OPTIONS}
              onChange={(next) => {
                if (next) update.mutate({ effort: next });
              }}
            />
          </div>
        </section>

        <section className="rounded-[20px] bg-white/85 p-4 shadow-lg">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-[13px] font-medium text-muted-foreground">指令</h2>
            {!editingPrompt && (
              <Button variant="ghost" size="xs" onClick={() => setEditingPrompt(true)}>
                <PenLine size={12} /> 编辑
              </Button>
            )}
          </div>
          {editingPrompt ? (
            <div className="space-y-3">
              <Textarea
                value={promptDraft}
                rows={4}
                autoResize
                className="min-h-24 bg-muted"
                onChange={(event) => setPromptDraft(event.target.value)}
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditingPrompt(false);
                    setPromptDraft(task.prompt);
                  }}
                >
                  取消
                </Button>
                <Button
                  variant="brand"
                  size="sm"
                  disabled={!promptDraft.trim() || update.isPending}
                  onClick={() =>
                    update.mutate(
                      { prompt: promptDraft.trim() },
                      {
                        onSuccess: () => {
                          setEditingPrompt(false);
                          toast("已更新", "success");
                        },
                      },
                    )
                  }
                >
                  {update.isPending ? <Spinner /> : null} 保存
                </Button>
              </div>
            </div>
          ) : (
            <p className="text-[14px] leading-6 whitespace-pre-wrap text-foreground">
              {task.prompt}
            </p>
          )}
        </section>

        {runs.length > 0 && (
          <section>
            <h2 className="mb-2 pl-1 text-[12px] font-medium text-muted-foreground">最近运行</h2>
            <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/85 shadow-lg">
              {runs.slice(0, 10).map((run) => (
                <div key={run.id}>
                  <Link
                    to={`/tasks/${encodeURIComponent(run.task_id)}`}
                    className="group flex items-center justify-between gap-3 px-4 py-3 text-[13px] transition-colors hover:bg-white"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-heading">
                        {run.conclusion?.summary || task.title}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                        {formatDateTime(run.started_at)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <StatusPill status={run.status} />
                      <ChevronRight
                        size={14}
                        className="text-muted-foreground/60 transition-transform group-hover:translate-x-0.5"
                      />
                    </div>
                  </Link>
                  {runArtifactRefs(run).length > 0 && (
                    <div className="flex flex-wrap gap-x-3 gap-y-1 px-4 pb-3 text-[11px] text-info">
                      {runArtifactRefs(run).map((ref) => (
                        <Link
                          key={`${ref.artifact_id}:${ref.version}`}
                          to={artifactPath(ref.artifact_id, ref.version)}
                        >
                          交付 v{ref.version}
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {!task.is_system && (
          <button
            type="button"
            onClick={() => setDeleteOpen(true)}
            className="w-full rounded-[16px] bg-white/85 py-3 text-center text-[14px] font-medium text-destructive shadow-lg transition-colors hover:bg-white"
          >
            删除定时任务
          </button>
        )}
      </div>

      <Modal
        open={cronModalOpen}
        onClose={() => setCronModalOpen(false)}
        title="调整执行时间"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCronModalOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!cronDraft.trim() || update.isPending}
              onClick={() =>
                update.mutate(
                  { crons: [cronDraft.trim()] },
                  {
                    onSuccess: () => {
                      setCronModalOpen(false);
                      toast("已更新", "success");
                    },
                  },
                )
              }
            >
              {update.isPending ? <Spinner /> : null} 保存
            </Button>
          </>
        }
      >
        <Field label="Cron 表达式">
          <Input
            className="font-mono"
            value={cronDraft}
            onChange={(event) => setCronDraft(event.target.value)}
          />
        </Field>
        <RadioChipGroup
          aria-label="常用执行节奏"
          value={cronDraft}
          options={CRON_PRESETS.map((preset) => ({ value: preset.expr, label: preset.label }))}
          onChange={(next) => {
            if (next) setCronDraft(next);
          }}
        />
      </Modal>

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="删除这个定时任务？"
        description="删除后不会再自动运行。"
        confirmLabel="删除"
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </div>
  );
};
