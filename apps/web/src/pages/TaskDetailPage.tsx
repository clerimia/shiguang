import type { OutboxMessage, TaskStatus, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUp,
  Ban,
  CheckCircle2,
  ChevronLeft,
  Loader2,
  Repeat,
  Settings,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MessageView } from "../components/MessageView";
import { useToast } from "../components/toast";
import { ConfirmDialog, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { scopedKey, useCare } from "../lib/care";
import { cn, formatDateTime, formatTime, groupByDay, sourceLabel } from "../lib/utils";

type Entry =
  | { kind: "user"; id: string; created_at: string; message: UserMessage }
  | { kind: "assistant"; id: string; created_at: string; message: OutboxMessage };

const activeStatuses: TaskStatus[] = ["running", "waiting_approval"];

const PRODUCTION_LABEL: Record<string, string> = {
  success: "完成",
  partial: "部分完成",
  degraded: "降级完成",
  failed: "失败",
};

export const TaskDetailPage = () => {
  const { id = "" } = useParams();
  const [reply, setReply] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { viewMemberId, isCareView } = useCare();

  const detail = useQuery({
    queryKey: scopedKey("task", viewMemberId, id),
    queryFn: () => api.taskDetail(id),
    enabled: Boolean(id),
    refetchInterval: 6_000,
  });

  const sendReply = useMutation({
    mutationFn: () =>
      api.replyTask(id, { text: reply.trim(), client_event_id: crypto.randomUUID() }),
    onSuccess: async () => {
      setReply("");
      await queryClient.invalidateQueries({ queryKey: scopedKey("task", viewMemberId, id) });
      void queryClient.invalidateQueries({ queryKey: scopedKey("tasks", viewMemberId) });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "发送失败", "error"),
  });

  const cancel = useMutation({
    mutationFn: () => api.cancelTask(id),
    onSuccess: async () => {
      setCancelOpen(false);
      await queryClient.invalidateQueries({ queryKey: scopedKey("task", viewMemberId, id) });
      void queryClient.invalidateQueries({ queryKey: scopedKey("tasks", viewMemberId) });
      toast("任务已中止", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "操作失败", "error"),
  });

  const entries = useMemo<Entry[]>(() => {
    const data = detail.data;
    if (!data) return [];
    const items: Entry[] = [
      ...data.user_messages.map<Entry>((message) => ({
        kind: "user",
        id: message.id,
        created_at: message.created_at,
        message,
      })),
      ...data.messages.map<Entry>((record) => ({
        kind: "assistant",
        id: record.id,
        created_at: record.created_at,
        message: record,
      })),
    ];
    return items.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }, [detail.data]);

  const groups = useMemo(() => groupByDay(entries), [entries]);

  if (detail.isPending) {
    return (
      <div className="flex h-full items-center justify-center py-20">
        <Spinner className="text-muted-foreground/50" />
      </div>
    );
  }

  if (detail.isError || !detail.data) {
    return (
      <div className="h-full overflow-y-auto px-4 py-20 text-center md:px-5">
        <h1 className="text-lg font-medium text-heading">任务不存在</h1>
        <Link
          to="/tasks"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
        >
          返回任务列表
        </Link>
      </div>
    );
  }

  const { task, steps } = detail.data;
  const active = activeStatuses.includes(task.status);
  const cancelled = task.status === "cancelled";
  const canSend = Boolean(reply.trim()) && !sendReply.isPending;

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto px-3 py-2 sm:px-4",
          cancelled || isCareView ? "scroll-pad-nav" : "scroll-pad-island",
        )}
      >
        <div className="single-col">
          <header className="mb-4 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <Link
                to="/tasks"
                aria-label="返回"
                className="flex size-9 shrink-0 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
              >
                <ChevronLeft size={17} />
              </Link>
              <div className="min-w-0">
                <h1 className="truncate text-[18px] leading-6 font-medium text-heading">
                  {task.title}
                </h1>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                  <span>{sourceLabel(task.source)}</span>
                  {task.routine_id && (
                    <span className="inline-flex items-center gap-1">
                      <Repeat size={11} /> 周期任务
                    </span>
                  )}
                  <span>{formatDateTime(task.created_at)}</span>
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <StatusPill status={task.status} />
              {task.routine_id && (
                <Link
                  to={`/routines/${encodeURIComponent(task.routine_id)}`}
                  aria-label="定时配置"
                  className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
                >
                  <Settings size={15} />
                </Link>
              )}
              {active && !isCareView && (
                <Button variant="secondary" size="sm" onClick={() => setCancelOpen(true)}>
                  <Ban size={13} /> 中止
                </Button>
              )}
            </div>
          </header>

          {task.conclusion && (
            <div className="mb-5 rounded-[20px] bg-white/85 p-4 shadow-lg">
              <div className="mb-1 text-[11px] font-medium text-muted-foreground uppercase">
                结论 · {PRODUCTION_LABEL[task.conclusion.kind] ?? task.conclusion.kind}
              </div>
              <p className="text-[14px] leading-5 text-foreground">{task.conclusion.summary}</p>
            </div>
          )}

          <section className="mb-6">
            <h2 className="mb-2.5 pl-1 text-[13px] font-medium text-heading">执行轨迹</h2>
            <div className="rounded-[20px] bg-white/85 p-4 shadow-lg">
              <ol className="space-y-0">
                {steps.map((step, index) => (
                  <li key={step.id} className="flex gap-3">
                    <div className="flex flex-col items-center">
                      <span
                        className={cn(
                          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full",
                          step.status === "done" && "text-success",
                          step.status === "failed" && "text-destructive",
                          step.status === "started" && "text-info",
                        )}
                      >
                        {step.status === "done" && <CheckCircle2 size={13} />}
                        {step.status === "failed" && <AlertCircle size={13} />}
                        {step.status === "started" && (
                          <Loader2 size={13} className="animate-spin" />
                        )}
                      </span>
                      {index < steps.length - 1 && <span className="my-1 w-px flex-1 bg-border" />}
                    </div>
                    <div className="min-w-0 flex-1 pb-3.5 last:pb-0">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="text-[13px] font-medium text-heading">
                          {step.step_name}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {formatTime(step.created_at)}
                        </span>
                      </div>
                      {step.detail && (
                        <p className="mt-1 text-xs leading-5 whitespace-pre-wrap text-muted-foreground">
                          {step.detail}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          </section>

          <section className="pb-4">
            <h2 className="mb-2.5 pl-1 text-[13px] font-medium text-heading">任务对话</h2>

            <div className="space-y-6">
              {groups.map((group) => (
                <div key={group.key}>
                  <div className="mb-2 text-center text-[11px] text-muted-foreground">
                    {group.label}
                  </div>
                  <div className="space-y-4">
                    {group.items.map((item) =>
                      item.kind === "user" ? (
                        <div key={`u:${item.id}`} className="flex justify-end">
                          <div className="max-w-[82%] min-w-0">
                            <div className="rounded-[20px] rounded-br-[6px] bg-bubble-user px-3.5 py-2.5 text-[14px] leading-5 whitespace-pre-wrap text-foreground">
                              {item.message.content}
                            </div>
                            <div className="mt-1 pr-1 text-right text-[11px] text-muted-foreground">
                              {formatTime(item.message.created_at)}
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div key={`a:${item.id}`} className="flex justify-start">
                          <div className="max-w-[92%] min-w-0">
                            <div className="rounded-[18px] rounded-bl-[6px] bg-bubble-assistant px-4 py-3 shadow-soft">
                              <MessageView message={item.message} />
                            </div>
                            <div className="mt-1 pl-1 text-[11px] text-muted-foreground">
                              {formatTime(item.message.created_at)} · 内容由 AI 生成
                            </div>
                          </div>
                        </div>
                      ),
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      {!cancelled && !isCareView && (
        <div className="floating-composer-wrap px-3 sm:px-4">
          <div className="single-col">
            <div className="floating-island pointer-events-auto flex items-end gap-2 rounded-[26px] p-1.5">
              <Textarea
                value={reply}
                rows={1}
                autoResize
                submitShortcut="mod+enter"
                onSubmit={() => {
                  if (canSend) sendReply.mutate();
                }}
                placeholder="继续追问"
                className="max-h-32 min-h-9 flex-1 resize-none border-0 bg-transparent px-2.5 py-2 text-[14px] leading-5 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
                onChange={(event) => setReply(event.target.value)}
              />
              <button
                type="button"
                aria-label="发送"
                disabled={!canSend}
                onClick={() => sendReply.mutate()}
                className={cn(
                  "flex size-9 shrink-0 items-center justify-center rounded-full transition-all",
                  canSend
                    ? "bg-composer-send text-white hover:brightness-110"
                    : "bg-secondary text-muted-foreground/50",
                )}
              >
                {sendReply.isPending ? <Spinner /> : <ArrowUp size={17} />}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        title="中止这个任务？"
        description="已产生的记录会保留。"
        confirmLabel="中止"
        pending={cancel.isPending}
        onConfirm={() => cancel.mutate()}
      />
    </div>
  );
};
