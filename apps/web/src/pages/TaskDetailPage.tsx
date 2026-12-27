import {
  dedupeArtifactRefs,
  type ArtifactRef,
  type OutboxMessage,
  type TaskRunStatus,
  type TaskUpdateStrategy,
  type UserMessage,
} from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUp,
  Ban,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Repeat,
  Settings,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { MessageView } from "../components/MessageView";
import { useToast } from "../components/toast";
import { ConfirmDialog, Spinner, StatusPill } from "../components/ui";
import { api, ApiRequestError } from "../lib/api";
import {
  handoffItemKey,
  readPendingHandoff,
  subscribePendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "../lib/handoff";
import {
  artifactTypeDotClass,
  cn,
  formatDateTime,
  formatTime,
  groupByDay,
  sourceLabel,
  timeAgo,
} from "../lib/utils";

type Entry =
  | { kind: "user"; id: string; created_at: string; message: UserMessage }
  | { kind: "assistant"; id: string; created_at: string; message: OutboxMessage };

const activeStatuses: TaskRunStatus[] = ["queued", "running", "waiting"];

const PRODUCTION_LABEL: Record<string, string> = {
  success: "完成",
  partial: "部分完成",
  degraded: "降级完成",
  failed: "失败",
};

const isModelUnavailableError = (error: unknown): boolean =>
  error instanceof ApiRequestError && (error.code === "MODEL_UNAVAILABLE" || error.status === 503);

const isValidArtifactHandoff = (item: PendingHandoffItem): boolean =>
  item.kind === "artifact" &&
  typeof item.version === "number" &&
  Number.isSafeInteger(item.version) &&
  item.version >= 1;

export const TaskDetailPage = () => {
  const { id = "" } = useParams();
  const location = useLocation();
  const currentLocation = `${location.pathname}${location.search}`;
  const [reply, setReply] = useState("");
  const [strategy, setStrategy] = useState<TaskUpdateStrategy>("steer");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [handoffArtifacts, setHandoffArtifacts] = useState<PendingHandoffItem[]>(() =>
    readPendingHandoff().filter(isValidArtifactHandoff),
  );
  const [replyError, setReplyError] = useState<{
    message: string;
    isModelUnavailable: boolean;
  } | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  useEffect(() => {
    const sync = () => {
      setHandoffArtifacts(readPendingHandoff().filter(isValidArtifactHandoff));
    };
    return subscribePendingHandoff(sync);
  }, []);

  const detail = useQuery({
    queryKey: ["task", id],
    queryFn: () => api.taskDetail(id),
    enabled: Boolean(id),
    refetchInterval: 6_000,
  });

  const sendReply = useMutation({
    mutationFn: (payload: { text: string; sourceArtifactRefs: ArtifactRef[] }) =>
      api.replyTask(id, {
        text: payload.text,
        strategy,
        ...(payload.sourceArtifactRefs.length > 0
          ? { source_artifact_refs: payload.sourceArtifactRefs }
          : {}),
        client_event_id: crypto.randomUUID(),
      }),
    onMutate: () => {
      setReplyError(null);
    },
    onSuccess: async (_res, payload) => {
      setReply("");
      setReplyError(null);
      if (payload.sourceArtifactRefs.length > 0) {
        const sentKeys = new Set(
          payload.sourceArtifactRefs.map((ref) => `artifact:${ref.artifact_id}@${ref.version}`),
        );
        const remaining = readPendingHandoff().filter(
          (item) => !sentKeys.has(handoffItemKey(item)),
        );
        writePendingHandoff(remaining);
      }
      await queryClient.invalidateQueries({ queryKey: ["task", id] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "发送失败";
      setReplyError({ message, isModelUnavailable: isModelUnavailableError(error) });
      toast(message, "error");
    },
  });

  const cancel = useMutation({
    mutationFn: () => api.cancelTask(id),
    onSuccess: async ({ ok }) => {
      setCancelOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["task", id] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      if (ok) toast("任务已中止", "success");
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

  const { task, latest_steps: steps, artifacts } = detail.data;
  const active = detail.data.runs.some((run) => activeStatuses.includes(run.status));
  const running =
    task.status === "running" || detail.data.runs.some((run) => run.status === "running");
  const cancelled = task.status === "cancelled";
  const canSend = Boolean(reply.trim()) && !sendReply.isPending;

  const submitReply = () => {
    if (!canSend) return;
    const sourceArtifactRefs = dedupeArtifactRefs(
      handoffArtifacts.flatMap((item) =>
        typeof item.version === "number"
          ? [{ artifact_id: item.id, version: item.version }]
          : [],
      ),
    );
    sendReply.mutate({ text: reply.trim(), sourceArtifactRefs });
  };

  const removeArtifactRef = (target: PendingHandoffItem) => {
    const key = handoffItemKey(target);
    writePendingHandoff(readPendingHandoff().filter((item) => handoffItemKey(item) !== key));
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto px-3 py-2 sm:px-4",
          cancelled ? "scroll-pad-nav" : "scroll-pad-island",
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
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground tabular-nums">
                  <span>{sourceLabel(task.source)}</span>
                  {(task.kind === "routine" || task.is_system) && (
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
              {(task.kind === "routine" || task.is_system) && (
                <Link
                  to={`/routines/${encodeURIComponent(task.id)}`}
                  aria-label="定时配置"
                  className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
                >
                  <Settings size={15} />
                </Link>
              )}
              {active && (
                <Button variant="secondary" size="sm" onClick={() => setCancelOpen(true)}>
                  <Ban size={13} /> 中止
                </Button>
              )}
            </div>
          </header>

          {task.latest_conclusion && (
            <div className="mb-5 rounded-[20px] bg-white/85 p-4 shadow-lg">
              <div className="mb-1 text-[11px] font-medium text-muted-foreground uppercase">
                结论 ·{" "}
                {PRODUCTION_LABEL[task.latest_conclusion.kind] ?? task.latest_conclusion.kind}
              </div>
              <p className="text-[14px] leading-5 text-foreground">
                {task.latest_conclusion.summary}
              </p>
            </div>
          )}

          {artifacts.length > 0 && (
            <section className="mb-6">
              <h2 className="mb-2.5 pl-1 text-[13px] font-medium text-heading">交付</h2>
              <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white/85 shadow-lg">
                {artifacts.map((artifact) => (
                  <Link
                    key={artifact.id}
                    to={`/artifacts/${encodeURIComponent(artifact.artifact_id)}?v=${artifact.version}`}
                    state={{ from: currentLocation }}
                    className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-white"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        artifactTypeDotClass(artifact.type),
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-heading">
                      {artifact.title}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      v{artifact.version}
                    </span>
                    <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                      {timeAgo(artifact.created_at)}
                    </span>
                    <ChevronRight
                      size={14}
                      className="shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5"
                    />
                  </Link>
                ))}
              </div>
            </section>
          )}

          {steps.length > 0 && (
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
                        {index < steps.length - 1 && (
                          <span className="my-1 w-px flex-1 bg-border" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 pb-3.5 last:pb-0">
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="text-[13px] font-medium text-heading">
                            {step.step_name}
                          </span>
                          <span className="text-[11px] text-muted-foreground tabular-nums">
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
          )}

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
                            <div className="mt-1 pr-1 text-right text-[11px] text-muted-foreground tabular-nums">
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
                            <div className="mt-1 pl-1 text-[11px] text-muted-foreground tabular-nums">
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

      {!cancelled && (
        <div className="floating-composer-wrap px-3 sm:px-4">
          <div className="single-col space-y-2">
            {running && (
              <div className="pointer-events-auto flex justify-end">
                <SegmentedControl
                  value={strategy}
                  onValueChange={(value) => {
                    if (value === "steer" || value === "enqueue") setStrategy(value);
                  }}
                >
                  <SegmentedControlItem value="steer">立即纠偏</SegmentedControlItem>
                  <SegmentedControlItem value="enqueue">完成后追加</SegmentedControlItem>
                </SegmentedControl>
              </div>
            )}

            {replyError && (
              <div
                role="alert"
                className="floating-island pointer-events-auto flex items-center gap-2 rounded-2xl px-3 py-2 text-[12px] text-destructive"
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-destructive"
                />
                <span className="min-w-0 flex-1 truncate">{replyError.message}</span>
                {replyError.isModelUnavailable && (
                  <Link
                    to="/settings?section=model"
                    className="shrink-0 font-medium text-info hover:underline"
                  >
                    前往模型设置
                  </Link>
                )}
                <button
                  type="button"
                  aria-label="关闭错误提示"
                  onClick={() => setReplyError(null)}
                  className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading"
                >
                  <X size={11} />
                </button>
              </div>
            )}

            {handoffArtifacts.length > 0 && (
              <div className="floating-island pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-2xl px-3 py-2">
                <span className="h-4 w-0.5 shrink-0 rounded-full bg-warm" aria-hidden="true" />
                {handoffArtifacts.map((item) => {
                  const label = `${item.preview || "交付"} v${item.version}`;
                  return (
                    <span
                      key={handoffItemKey(item)}
                      className="inline-flex max-w-[220px] items-center gap-1 rounded-full bg-secondary/80 px-2.5 py-1 text-xs text-heading"
                    >
                      <span className="truncate">{label}</span>
                      <button
                        type="button"
                        aria-label={`移除引用：${label}`}
                        onClick={() => removeArtifactRef(item)}
                        className="flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/10 hover:text-heading"
                      >
                        <X size={10} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            <div className="floating-island pointer-events-auto flex items-end gap-2 rounded-[26px] p-1.5">
              <Textarea
                value={reply}
                rows={1}
                autoResize
                submitShortcut="mod+enter"
                onSubmit={submitReply}
                placeholder="继续追问"
                className="max-h-32 min-h-9 flex-1 resize-none border-0 bg-transparent px-2.5 py-2 text-[14px] leading-5 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
                onChange={(event) => setReply(event.target.value)}
              />
              <button
                type="button"
                aria-label="发送"
                disabled={!canSend}
                onClick={submitReply}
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
