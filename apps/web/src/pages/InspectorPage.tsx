import type { OutboxCard } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Inbox, ListChecks, Moon, Send, Sparkles, Timer, Telescope } from "lucide-react";
import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import { DiffView } from "../components/DiffView";
import { cardPreview } from "../components/OutboxCardView";
import { useToast } from "../components/toast";
import { EmptyState, PageHeader, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { cn, formatDateTime, timeAgo } from "../lib/utils";

const jsonPreview = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
};

const duration = (ms: number): string => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

const Panel = ({
  title,
  icon,
  hint,
  children,
  className,
}: {
  title: string;
  icon: ReactNode;
  hint?: string;
  children: ReactNode;
  className?: string;
}) => (
  <section className={cn("card overflow-hidden", className)}>
    <header className="flex items-center gap-2 border-b border-line/70 px-4 py-3">
      <span className="text-amber">{icon}</span>
      <h2 className="font-display text-base font-semibold text-ink">{title}</h2>
      {hint && <span className="ml-auto text-[10px] text-ink-faint">{hint}</span>}
    </header>
    <div className="p-4">{children}</div>
  </section>
);

const RENDER_LABELS: Record<OutboxCard["render_type"], string> = {
  text_bubble: "文本气泡",
  task_portal_card: "任务门户",
  defer_approval_form: "审批表单",
  briefing_card: "晨间简报",
};

const Stat = ({ icon, label, value }: { icon: ReactNode; label: string; value: number }) => (
  <div className="card flex items-center gap-3 px-4 py-3.5">
    <span className="flex size-9 items-center justify-center rounded-full bg-paper-deep text-amber">
      {icon}
    </span>
    <div>
      <div className="font-display text-xl leading-none font-semibold text-ink">{value}</div>
      <div className="mt-1 text-[10px] tracking-wider text-ink-faint">{label}</div>
    </div>
  </div>
);

export const InspectorPage = () => {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const overview = useQuery({
    queryKey: ["inspector"],
    queryFn: () => api.inspector(20),
    refetchInterval: 15_000,
  });

  const trigger = useMutation({
    mutationFn: api.triggerDreaming,
    onSuccess: (result) => {
      toast(result.workflow_id ? "Dreaming 已在后台开始" : "Dreaming 已在当前实例触发", "success");
      void queryClient.invalidateQueries({ queryKey: ["inspector"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "触发失败", "error"),
  });

  const data = overview.data;

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        eyebrow="Glass Box"
        title="透明视界"
        description="看清它为什么醒来、做了什么、写下了什么。这里没有黑箱。"
        actions={
          <button
            type="button"
            className="btn-ghost text-xs"
            disabled={trigger.isPending}
            onClick={() => trigger.mutate()}
          >
            {trigger.isPending ? <Spinner /> : <Moon size={14} />} 触发一次 Dreaming
          </button>
        }
      />

      {overview.isPending && (
        <div className="flex justify-center py-20">
          <Spinner className="text-ink-faint" />
        </div>
      )}

      {overview.isError && (
        <EmptyState
          icon={<Telescope size={38} className="text-ink-faint" />}
          title="暂时读不到运行状态"
          description="稍后重试，或确认 Worker 仍在运行。"
          action={
            <button type="button" className="btn-ghost" onClick={() => void overview.refetch()}>
              重新加载
            </button>
          }
        />
      )}

      {data && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat icon={<Inbox size={15} />} label="待处理事件" value={data.stats.pending_events} />
            <Stat icon={<Send size={15} />} label="待投递卡片" value={data.stats.pending_outbox} />
            <Stat
              icon={<ListChecks size={15} />}
              label="活跃任务"
              value={data.stats.active_tasks}
            />
            <Stat icon={<BookOpen size={15} />} label="记忆文件" value={data.stats.memory_files} />
          </div>

          <Panel title="夜间整理" icon={<Moon size={15} />} hint="最近 5 次 Dreaming">
            {data.latest_dreaming_diffs.length === 0 ? (
              <p className="py-6 text-center text-xs leading-6 text-ink-faint">
                还没有整理记录。每天凌晨 3:00 会自动醒来一次，也可以手动触发。
              </p>
            ) : (
              <div className="space-y-3">
                {data.latest_dreaming_diffs.map((diff) => (
                  <div
                    key={diff.run_id}
                    className="overflow-hidden rounded-xl border border-line bg-paper/50"
                  >
                    <div className="flex flex-wrap items-center gap-2 border-b border-line/60 px-3 py-2 text-[11px]">
                      <Sparkles size={12} className="text-amber" />
                      <code className="text-ink-mute">{diff.run_id}</code>
                      <span className="text-ink-faint">·</span>
                      <span className="text-ink-faint">{formatDateTime(diff.created_at)}</span>
                      <span className="ml-auto text-ink-faint">
                        {diff.files.length > 0 ? `${diff.files.length} 个文件变更` : "无变更"}
                      </span>
                    </div>
                    {diff.files.length > 0 && (
                      <div className="divide-y divide-line/60">
                        {diff.files.map((file) => (
                          <details key={file.path} className="group">
                            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs text-ink-soft hover:bg-paper-deep/40">
                              <span className="truncate">{file.path}</span>
                              <span className="ml-auto shrink-0 text-[10px] text-ink-faint">
                                {file.prev_md === null
                                  ? "新建"
                                  : file.next_md === null
                                    ? "删除"
                                    : "修改"}
                              </span>
                            </summary>
                            <div className="px-3 pb-3">
                              <DiffView
                                prev={file.prev_md}
                                next={file.next_md}
                                className="max-h-72"
                              />
                            </div>
                          </details>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <div className="grid gap-5 lg:grid-cols-2">
            <Panel
              title="运行轨迹"
              icon={<ListChecks size={15} />}
              hint={`${data.run_traces.length} 条`}
            >
              {data.run_traces.length === 0 ? (
                <p className="py-6 text-center text-xs text-ink-faint">还没有 Agent 运行记录。</p>
              ) : (
                <ul className="space-y-2.5">
                  {data.run_traces.map((trace) => (
                    <li
                      key={trace.id}
                      className="rounded-xl border border-line/70 bg-paper/40 px-3 py-2.5"
                    >
                      <div className="flex items-center gap-2">
                        <StatusPill status={trace.outcome} />
                        <code className="truncate text-[11px] text-ink-mute">
                          {trace.trigger_source}
                        </code>
                        <span className="ml-auto shrink-0 text-[10px] text-ink-faint">
                          {timeAgo(trace.created_at)}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-ink-faint">
                        <span>{trace.batched_event_count} 个事件</span>
                        <span>{duration(trace.duration_ms)}</span>
                        <span>{trace.tokens_used} tokens</span>
                        <span className="truncate">{trace.session_id}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            <Panel
              title="事件收件箱"
              icon={<Inbox size={15} />}
              hint={`${data.stats.pending_events} 待处理`}
            >
              {data.inbox_recent.length === 0 ? (
                <p className="py-6 text-center text-xs text-ink-faint">收件箱是空的。</p>
              ) : (
                <ul className="space-y-2">
                  {data.inbox_recent.map((event) => (
                    <li key={event.id} className="rounded-lg border border-line/70 px-3 py-2">
                      <div className="flex items-center gap-2">
                        <StatusPill status={event.status} />
                        <code className="truncate text-[11px] text-ink-soft">
                          {event.event_type}
                        </code>
                        <span className="ml-auto shrink-0 text-[10px] text-ink-faint">
                          {timeAgo(event.created_at)}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-[10px] text-ink-faint">
                        <span className="truncate">→ {event.target_session_id}</span>
                        {event.attempts > 0 && <span>· 重试 {event.attempts}</span>}
                      </div>
                      <details className="mt-1">
                        <summary className="cursor-pointer text-[10px] text-ink-faint hover:text-ink">
                          payload
                        </summary>
                        <pre className="mt-1 max-h-32 overflow-auto rounded bg-paper-deep/60 p-2 font-mono text-[10px] leading-4 text-ink-mute">
                          {jsonPreview(event.payload)}
                        </pre>
                      </details>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            <Panel
              title="定时器"
              icon={<Timer size={15} />}
              hint={`${data.active_timers.length} 个`}
            >
              {data.active_timers.length === 0 ? (
                <p className="py-6 text-center text-xs text-ink-faint">没有等待中的定时器。</p>
              ) : (
                <ul className="space-y-2">
                  {data.active_timers.map((timer) => (
                    <li key={timer.id} className="rounded-lg border border-line/70 px-3 py-2">
                      <div className="flex items-center gap-2">
                        <span className="chip bg-paper-deep px-1.5 py-0.5 text-[10px] text-ink-mute">
                          {timer.kind === "follow_up" ? "跟进" : "日程"}
                        </span>
                        <span className="text-[11px] text-ink-soft">
                          {formatDateTime(timer.due_at)}
                        </span>
                        <StatusPill status={timer.status} className="ml-auto" />
                      </div>
                      {timer.note && (
                        <p className="mt-1 line-clamp-2 text-[10px] leading-4 text-ink-faint">
                          {timer.note}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            <Panel title="最近投递" icon={<Send size={15} />} hint="Outbox">
              {data.outbox_recent.length === 0 ? (
                <p className="py-6 text-center text-xs text-ink-faint">还没有投递记录。</p>
              ) : (
                <ul className="space-y-2">
                  {data.outbox_recent.map((card) => {
                    const taskId = card.target_channel.startsWith("task:")
                      ? card.target_channel.slice(5)
                      : null;
                    return (
                      <li key={card.id} className="rounded-lg border border-line/70 px-3 py-2">
                        <div className="flex items-center gap-2 text-[10px] text-ink-faint">
                          <span className="chip bg-paper-deep px-1.5 py-0.5 text-ink-mute">
                            {RENDER_LABELS[card.render_type]}
                          </span>
                          {taskId ? (
                            <Link
                              to={`/tasks/${taskId}`}
                              className="truncate text-amber hover:underline"
                            >
                              → 任务
                            </Link>
                          ) : (
                            <span>→ 主对话</span>
                          )}
                          <span className="ml-auto shrink-0">{timeAgo(card.created_at)}</span>
                        </div>
                        <p className="mt-1 line-clamp-1 text-[11px] text-ink-soft">
                          {cardPreview(card)}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Panel>
          </div>
        </div>
      )}
    </div>
  );
};
