import type { OutboxMessage, TaskStatus, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowLeft, Ban, CheckCircle2, Loader2, Repeat, Send } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MessageView } from "../components/MessageView";
import { useToast } from "../components/toast";
import { Modal, PageHeader, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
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

  const detail = useQuery({
    queryKey: ["task", id],
    queryFn: () => api.taskDetail(id),
    enabled: Boolean(id),
    refetchInterval: 6_000,
  });

  const sendReply = useMutation({
    mutationFn: () =>
      api.replyTask(id, { text: reply.trim(), client_event_id: crypto.randomUUID() }),
    onSuccess: async () => {
      setReply("");
      await queryClient.invalidateQueries({ queryKey: ["task", id] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "发送失败", "error"),
  });

  const cancel = useMutation({
    mutationFn: () => api.cancelTask(id),
    onSuccess: async () => {
      setCancelOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["task", id] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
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
      <div className="flex justify-center py-20">
        <Spinner className="text-muted-foreground/50" />
      </div>
    );
  }

  if (detail.isError || !detail.data) {
    return (
      <div className="py-20 text-center">
        <h1 className="text-lg font-semibold text-heading">任务不存在</h1>
        <Button variant="secondary" className="mt-5" asChild>
          <Link to="/tasks">
            <ArrowLeft size={14} /> 返回任务列表
          </Link>
        </Button>
      </div>
    );
  }

  const { task, steps } = detail.data;
  const active = activeStatuses.includes(task.status);
  const cancelled = task.status === "cancelled";

  return (
    <div>
      <Button variant="ghost" size="xs" asChild className="mb-4 -ml-2 text-muted-foreground">
        <Link to="/tasks">
          <ArrowLeft size={13} /> 任务
        </Link>
      </Button>

      <PageHeader
        title={task.title}
        actions={
          <>
            <StatusPill status={task.status} />
            {active && (
              <Button variant="ghost" size="sm" onClick={() => setCancelOpen(true)}>
                <Ban size={13} /> 中止
              </Button>
            )}
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground/50">
        <span>{sourceLabel(task.source)}</span>
        {task.routine_id && (
          <span className="inline-flex items-center gap-1">
            <Repeat size={11} /> 周期任务
          </span>
        )}
        <span>{formatDateTime(task.created_at)}</span>
      </div>

      {task.conclusion && (
        <div className="mb-6">
          <div className="mb-1 text-[11px] tracking-[0.14em] text-muted-foreground/60 uppercase">
            结论 · {PRODUCTION_LABEL[task.conclusion.kind] ?? task.conclusion.kind}
          </div>
          <p className="text-[14px] leading-6 text-foreground/85">{task.conclusion.summary}</p>
        </div>
      )}

      <section className="mb-8">
        <h2 className="mb-4 text-sm font-semibold text-heading">执行轨迹</h2>
        <ol className="space-y-0">
          {steps.map((step, index) => (
            <li key={step.id} className="flex gap-3">
              <div className="flex flex-col items-center">
                <span
                  className={cn(
                    "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full",
                    step.status === "done" && "text-success",
                    step.status === "failed" && "text-destructive",
                    step.status === "started" && "text-accent-foreground",
                  )}
                >
                  {step.status === "done" && <CheckCircle2 size={13} />}
                  {step.status === "failed" && <AlertCircle size={13} />}
                  {step.status === "started" && <Loader2 size={13} className="animate-spin" />}
                </span>
                {index < steps.length - 1 && <span className="my-1 w-px flex-1 bg-border" />}
              </div>
              <div className="min-w-0 flex-1 pb-4">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-sm text-foreground/80">{step.step_name}</span>
                  <span className="text-[11px] text-muted-foreground/40">
                    {formatTime(step.created_at)}
                  </span>
                </div>
                {step.detail && (
                  <p className="mt-1 text-[13px] leading-5 whitespace-pre-wrap text-muted-foreground">
                    {step.detail}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section>
        <h2 className="mb-4 text-sm font-semibold text-heading">任务对话</h2>

        <div className="space-y-8">
          {groups.map((group) => (
            <div key={group.key}>
              <div className="mb-2 text-[11px] tracking-[0.14em] text-muted-foreground/50 uppercase">
                {group.label}
              </div>
              <div className="space-y-4">
                {group.items.map((item) =>
                  item.kind === "user" ? (
                    <div key={`u:${item.id}`} className="flex justify-end">
                      <div className="max-w-[84%]">
                        <div className="rounded-[20px] rounded-br-[6px] bg-white/80 px-4 py-3 text-[14px] leading-6 whitespace-pre-wrap text-foreground">
                          {item.message.content}
                        </div>
                        <div className="mt-1 pr-1 text-right text-[11px] text-muted-foreground/40">
                          {formatTime(item.message.created_at)}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div key={`a:${item.id}`}>
                      <div className="mb-1 text-[11px] text-muted-foreground/40">
                        {formatTime(item.message.created_at)}
                      </div>
                      <MessageView message={item.message} />
                    </div>
                  ),
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      {!cancelled && (
        <div className="glass-panel-strong mt-8 rounded-[26px] p-2">
          <Textarea
            value={reply}
            rows={2}
            placeholder="继续追问"
            className="max-h-36 min-h-12 resize-none border-0 bg-transparent px-3 py-2 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
            onChange={(event) => setReply(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (reply.trim() && !sendReply.isPending) sendReply.mutate();
              }
            }}
          />
          <div className="flex justify-end px-2 pt-1">
            <Button
              size="icon-sm"
              className="rounded-full"
              aria-label="发送"
              disabled={!reply.trim() || sendReply.isPending}
              onClick={() => sendReply.mutate()}
            >
              {sendReply.isPending ? <Spinner /> : <Send size={14} />}
            </Button>
          </div>
        </div>
      )}

      <Modal
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        title="中止这个任务？"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCancelOpen(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate()}
            >
              {cancel.isPending ? <Spinner /> : null} 中止
            </Button>
          </>
        }
      >
        <p className="text-sm leading-6 text-foreground/70">已产生的记录会保留。</p>
      </Modal>
    </div>
  );
};
