import type { OutboxCard, TaskStatus, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowLeft,
  Ban,
  CheckCircle2,
  Clock3,
  ListChecks,
  Loader2,
  Send,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { OutboxCardView } from "../components/OutboxCardView";
import { useToast } from "../components/toast";
import { Modal, PageHeader, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { cn, formatTime, groupByDay } from "../lib/utils";

type Entry =
  | { kind: "user"; id: string; created_at: string; message: UserMessage }
  | { kind: "assistant"; id: string; created_at: string; card: OutboxCard };

const activeStatuses: TaskStatus[] = ["running", "waiting_approval"];

export const TaskDetailPage = () => {
  const { id = "" } = useParams();
  const [reply, setReply] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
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
      ...data.messages.map<Entry>((card) => ({
        kind: "assistant",
        id: card.id,
        created_at: card.created_at,
        card,
      })),
    ];
    return items.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }, [detail.data]);

  const groups = useMemo(() => groupByDay(entries), [entries]);

  if (detail.isPending) {
    return (
      <div className="flex justify-center py-20">
        <Spinner className="text-ink-faint" />
      </div>
    );
  }

  if (detail.isError || !detail.data) {
    return (
      <div className="py-20 text-center">
        <h1 className="font-display text-xl text-ink">任务不存在</h1>
        <p className="mt-2 text-sm text-ink-mute">它可能已经被删除，或链接有误。</p>
        <Link to="/tasks" className="btn-ghost mt-5">
          <ArrowLeft size={14} /> 返回任务列表
        </Link>
      </div>
    );
  }

  const { task, steps } = detail.data;
  const active = activeStatuses.includes(task.status);
  const cancelled = task.status === "cancelled";

  return (
    <div className="mx-auto max-w-3xl">
      <Link
        to="/tasks"
        className="mb-5 inline-flex items-center gap-1 text-xs text-ink-mute transition-colors hover:text-ink"
      >
        <ArrowLeft size={13} /> 任务
      </Link>

      <PageHeader
        eyebrow="Task Session"
        title={task.title}
        description={task.summary || "任务正在推进，新的进展会出现在下面。"}
        actions={
          <>
            <StatusPill status={task.status} />
            {active && (
              <button
                type="button"
                className="btn-ghost text-xs"
                onClick={() => setCancelOpen(true)}
              >
                <Ban size={13} /> 中止
              </button>
            )}
          </>
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-3 text-[11px] text-ink-faint">
        <span className="inline-flex items-center gap-1">
          <Clock3 size={11} /> 创建于 {formatTime(task.created_at)}
        </span>
        <span>更新于 {formatTime(task.updated_at)}</span>
        {task.routine_id && (
          <span className="chip bg-paper-deep px-1.5 py-0.5 text-[10px] text-ink-mute">
            由定时任务触发
          </span>
        )}
      </div>

      {task.status === "waiting_approval" && (
        <div className="mb-6 rounded-xl border border-amber-soft bg-amber-wash/50 px-4 py-3 text-xs leading-5 text-ink-soft">
          任务在等待你的确认。你可以在下面的对话里找到审批卡，修改后批准或拒绝。
        </div>
      )}

      <section className="card mb-6 p-4">
        <div className="mb-3 flex items-center gap-2">
          <ListChecks size={15} className="text-amber" />
          <h2 className="font-display text-base font-semibold text-ink">执行轨迹</h2>
          <span className="ml-auto text-[10px] text-ink-faint">{steps.length} 步</span>
        </div>
        {steps.length === 0 ? (
          <p className="py-4 text-center text-xs text-ink-faint">
            还没有落下的步骤。任务刚被唤醒时，这里会逐条记录。
          </p>
        ) : (
          <ol className="space-y-0">
            {steps.map((step, index) => (
              <li key={step.id} className="flex gap-3">
                <div className="flex flex-col items-center">
                  <span
                    className={cn(
                      "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full",
                      step.status === "done" && "bg-moss-wash text-moss",
                      step.status === "failed" && "bg-[#f5e2dc] text-clay",
                      step.status === "started" && "bg-amber-wash text-amber",
                    )}
                  >
                    {step.status === "done" && <CheckCircle2 size={13} />}
                    {step.status === "failed" && <AlertCircle size={13} />}
                    {step.status === "started" && <Loader2 size={13} className="animate-spin" />}
                  </span>
                  {index < steps.length - 1 && <span className="my-1 w-px flex-1 bg-line" />}
                </div>
                <div className="min-w-0 flex-1 pb-4">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="text-sm font-medium text-ink">{step.step_name}</span>
                    <span className="text-[10px] text-ink-faint">
                      {formatTime(step.created_at)}
                    </span>
                  </div>
                  {step.detail && (
                    <p className="mt-1 text-xs leading-5 whitespace-pre-wrap text-ink-mute">
                      {step.detail}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section>
        <div className="mb-3 flex items-center gap-2">
          <h2 className="font-display text-base font-semibold text-ink">任务对话</h2>
          <span className="text-[10px] text-ink-faint">只在这个任务里发生</span>
        </div>

        <div className="space-y-6">
          {groups.map((group) => (
            <div key={group.key}>
              <div className="mb-3 flex items-center gap-3">
                <span className="text-[10px] tracking-[0.14em] text-ink-faint">{group.label}</span>
                <span className="h-px flex-1 bg-line/60" />
              </div>
              <div className="space-y-4">
                {group.items.map((item) =>
                  item.kind === "user" ? (
                    <div key={`u:${item.id}`} className="flex justify-end">
                      <div className="max-w-[86%]">
                        <div className="rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-[13px] leading-6 whitespace-pre-wrap text-paper-card">
                          {item.message.content}
                        </div>
                        <div className="mt-1 text-right text-[10px] text-ink-faint">
                          {formatTime(item.created_at)}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div
                      key={`a:${item.id}`}
                      className="rounded-2xl border border-line/80 bg-paper-card/80 p-4"
                    >
                      <div className="mb-1 text-[10px] text-ink-faint">
                        {formatTime(item.created_at)}
                      </div>
                      <OutboxCardView card={item.card} />
                    </div>
                  ),
                )}
              </div>
            </div>
          ))}
          {entries.length === 0 && (
            <p className="rounded-xl border border-dashed border-line py-10 text-center text-xs text-ink-faint">
              任务还没有留下对话。
            </p>
          )}
        </div>
      </section>

      {!cancelled ? (
        <div className="card mt-6 p-2.5">
          <textarea
            ref={inputRef}
            value={reply}
            rows={2}
            placeholder={active ? "补充一点信息，让任务继续…" : "继续追问，或让任务接着做…"}
            className="max-h-36 min-h-12 w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-6 text-ink placeholder:text-ink-faint focus:outline-none"
            onChange={(event) => setReply(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (reply.trim() && !sendReply.isPending) sendReply.mutate();
              }
            }}
          />
          <div className="flex items-center justify-between px-1 pt-1">
            <span className="text-[10px] text-ink-faint">Ctrl / ⌘ + Enter 发送</span>
            <button
              type="button"
              className="btn-primary size-8 rounded-full p-0"
              aria-label="发送"
              disabled={!reply.trim() || sendReply.isPending}
              onClick={() => sendReply.mutate()}
            >
              {sendReply.isPending ? <Spinner /> : <Send size={14} />}
            </button>
          </div>
        </div>
      ) : (
        <p className="mt-6 text-center text-xs text-ink-faint">这个任务已中止，不能再追加消息。</p>
      )}

      <Modal
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        title="中止这个任务？"
        footer={
          <>
            <button type="button" className="btn-ghost" onClick={() => setCancelOpen(false)}>
              继续运行
            </button>
            <button
              type="button"
              className="btn-amber"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate()}
            >
              {cancel.isPending ? <Spinner /> : null} 确认中止
            </button>
          </>
        }
      >
        <p className="text-sm leading-6 text-ink-soft">
          中止后拾光不会再主动推进它，已有记录会保留。你仍然可以查看这段对话。
        </p>
      </Modal>
    </div>
  );
};
