import type { InspectorOverview, OutboxMessage, RunTrace } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Clock,
  Inbox as InboxIcon,
  Moon,
  Send,
  ShieldCheck,
  X,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DiffView } from "../components/DiffView";
import { messagePreview } from "../components/MessageView";
import { useToast } from "../components/toast";
import { EmptyState, PageHeader, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { useSelfBootstrap } from "../lib/auth";
import { scopedKey, useCare } from "../lib/care";
import { cn, formatDateTime, statusLabel, timeAgo } from "../lib/utils";

type PrimitiveKey = "timers" | "inbox" | "worker" | "memory" | "permissions" | "outbox";

const PRIMITIVES: Record<PrimitiveKey, string> = {
  timers: "Timers",
  inbox: "Inbox",
  worker: "Worker",
  memory: "Memory",
  permissions: "Permissions",
  outbox: "Outbox",
};

const SESSION_KIND_LABEL: Record<string, string> = {
  main_chat: "主对话",
  task: "任务",
  routine_setup: "例程设置",
  dreaming: "Dreaming",
};

const jsonPreview = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
};

const duration = (ms: number): string => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

const compact = (value: number): string => {
  if (value >= 10_000) return `${Math.round(value / 1000)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
};

const timeUntil = (iso: string, now = Date.now()): string => {
  const diff = new Date(iso).getTime() - now;
  if (diff <= 0) return "已到期";
  if (diff < 60_000) return "即将";
  if (diff < 3_600_000) return `${Math.ceil(diff / 60_000)} 分钟后`;
  if (diff < 86_400_000) return `${Math.ceil(diff / 3_600_000)} 小时后`;
  return `${Math.ceil(diff / 86_400_000)} 天后`;
};

const expiryLabel = (iso: string): string => {
  const left = timeUntil(iso);
  if (left === "已到期") return left;
  if (left === "即将") return "即将到期";
  return `${left}后到期`;
};

const outboxTarget = (card: OutboxMessage): { label: string; taskId: string | null } =>
  card.target_channel.startsWith("task:")
    ? { label: "任务", taskId: card.target_channel.slice(5) }
    : { label: "主对话", taskId: null };

const detailCount = (data: InspectorOverview, key: PrimitiveKey): string => {
  switch (key) {
    case "timers":
      return `${data.active_timers.length} 个待执行`;
    case "inbox":
      return `${data.inbox_recent.length} 条最近事件`;
    case "worker":
      return `${data.run_traces.length} 次运行`;
    case "memory":
      return `${data.latest_dreaming_diffs.length} 次整理`;
    case "permissions":
      return `${data.pending_approvals.length} 待审批`;
    case "outbox":
      return `${data.outbox_recent.length} 条最近投递`;
  }
};

/* ------------------------------------------------------------------ */
/* Diagram pieces                                                      */
/* ------------------------------------------------------------------ */

const TRIANGLE = {
  up: "border-x-[3px] border-x-transparent border-b-[4px] border-b-wire",
  down: "border-x-[3px] border-x-transparent border-t-[4px] border-t-wire",
  right: "border-y-[3px] border-y-transparent border-l-[4px] border-l-wire",
} as const;

const Triangle = ({ dir, className }: { dir: keyof typeof TRIANGLE; className?: string }) => (
  <span aria-hidden="true" className={cn("absolute size-0", TRIANGLE[dir], className)} />
);

const Wire = ({
  axis = "y",
  dir = "down",
  live,
  className,
}: {
  axis?: "y" | "y-to-x";
  dir?: "down" | "up";
  live?: "brand" | "warning";
  className?: string;
}) => (
  <span
    aria-hidden="true"
    className={cn(
      "relative flex w-full items-center justify-center",
      axis === "y" ? "h-5" : "h-5 @[560px]:h-full",
      className,
    )}
  >
    <span className={cn("bg-wire", axis === "y" ? "h-full w-px" : "h-full w-px @[560px]:hidden")} />
    {axis === "y-to-x" && <span className="hidden h-px w-full bg-wire @[560px]:block" />}

    {axis === "y" ? (
      <Triangle
        dir={dir}
        className={cn("left-1/2 -translate-x-1/2", dir === "up" ? "top-0" : "bottom-0")}
      />
    ) : (
      <>
        <Triangle dir="down" className="bottom-0 left-1/2 -translate-x-1/2 @[560px]:hidden" />
        <Triangle dir="right" className="top-1/2 right-0 hidden -translate-y-1/2 @[560px]:block" />
      </>
    )}

    {live && (
      <>
        <span
          className={cn(
            "flow-y absolute top-0 left-1/2 size-1 -translate-x-1/2 rounded-full",
            live === "brand" ? "bg-brand" : "bg-warning",
            axis === "y-to-x" && "@[560px]:hidden",
          )}
        />
        {axis === "y-to-x" && (
          <span
            className={cn(
              "flow-x absolute top-1/2 left-0 hidden size-1 -translate-y-1/2 rounded-full @[560px]:block",
              live === "brand" ? "bg-brand" : "bg-warning",
            )}
          />
        )}
      </>
    )}
  </span>
);

const Fork = () => (
  <span aria-hidden="true" className="relative col-span-2 block h-5">
    <span className="absolute top-0 right-[24%] left-[24%] h-px bg-wire" />
    <span className="absolute top-0 left-[24%] h-5 w-px -translate-x-1/2 bg-wire" />
    <span className="absolute top-0 right-[24%] h-5 w-px translate-x-1/2 bg-wire" />
    <Triangle dir="down" className="bottom-0 left-[24%] -translate-x-1/2" />
    <Triangle dir="down" className="right-[24%] bottom-0 translate-x-1/2" />
  </span>
);

const LoopUp = ({ className }: { className?: string }) => (
  <span
    aria-hidden="true"
    className={cn("hidden h-full w-full justify-center @[560px]:flex", className)}
  >
    <span className="relative h-full w-px bg-wire">
      <Triangle dir="up" className="top-0 left-1/2 -translate-x-1/2" />
    </span>
  </span>
);

const GroupLabel = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div className={cn("text-[11px] leading-[14px] font-medium text-muted-foreground", className)}>
    {children}
  </div>
);

type NodeTone = "success" | "warning" | "danger" | "muted";

const DOT: Record<NodeTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/40",
};

const TONE_TEXT: Record<NodeTone, string> = {
  success: "text-success",
  warning: "text-warning",
  danger: "text-destructive",
  muted: "text-muted-foreground",
};

const NodeStatus = ({
  tone,
  text,
  dark = false,
}: {
  tone: NodeTone;
  text: string;
  dark?: boolean;
}) => (
  <span
    className={cn(
      "inline-flex shrink-0 items-center gap-1.5 text-[11px] leading-[14px] font-medium",
      dark ? "text-white/75" : TONE_TEXT[tone],
    )}
  >
    <span className={cn("size-1.5 rounded-full", DOT[tone])} />
    {text}
  </span>
);

const PrimitiveNode = ({
  label,
  icon,
  value,
  hint,
  meta,
  footer,
  active,
  onSelect,
  dark = false,
  className,
}: {
  label: string;
  icon: ReactNode;
  value: string;
  hint: ReactNode;
  meta?: ReactNode;
  footer?: ReactNode;
  active: boolean;
  onSelect: () => void;
  dark?: boolean;
  className?: string;
}) => (
  <button
    type="button"
    aria-expanded={active}
    aria-controls={active ? "inspector-detail" : undefined}
    onClick={onSelect}
    className={cn(
      "group flex h-full min-w-0 flex-col justify-between gap-3 rounded-xl border p-3.5 text-left transition-colors duration-150",
      dark
        ? cn(
            "border-heading bg-heading text-primary-foreground shadow-md",
            active ? "ring-2 ring-brand/40" : "hover:brightness-110",
          )
        : cn("today-card hover:bg-white/90", active && "border-brand/50 bg-white/95"),
      className,
    )}
  >
    <span className="flex w-full items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          aria-hidden="true"
          className={cn(
            "shrink-0",
            dark
              ? active
                ? "text-white/80"
                : "text-white/55"
              : active
                ? "text-heading"
                : "text-muted-foreground",
          )}
        >
          {icon}
        </span>
        <span
          className={cn(
            "truncate text-[10px] font-medium tracking-[0.14em] uppercase",
            dark
              ? active
                ? "text-white/90"
                : "text-white/65"
              : active
                ? "text-heading"
                : "text-muted-foreground",
          )}
        >
          {label}
        </span>
      </span>
      <ChevronDown
        size={12}
        aria-hidden="true"
        className={cn(
          "shrink-0 transition-transform duration-150",
          active && "rotate-180",
          dark ? "text-white/55" : "text-muted-foreground",
        )}
      />
    </span>

    <span className="flex w-full items-end justify-between gap-2">
      <span className="min-w-0">
        <span
          className={cn(
            "block text-[22px] leading-none font-medium tabular-nums",
            dark ? "text-white" : "text-heading",
          )}
        >
          {value}
        </span>
        <span
          className={cn(
            "mt-1.5 block truncate text-[11px] leading-[14px]",
            dark ? "text-white/65" : "text-muted-foreground",
          )}
        >
          {hint}
        </span>
      </span>
      {meta}
    </span>

    {footer}
  </button>
);

const Sparkline = ({ traces }: { traces: RunTrace[] }) => {
  const bars = traces.slice(0, 16).reverse();
  if (bars.length === 0) return null;
  const max = Math.max(...bars.map((trace) => trace.duration_ms), 1);
  return (
    <span aria-hidden="true" className="flex h-5 w-full items-end gap-1">
      {bars.map((trace) => (
        <span
          key={trace.id}
          className={cn(
            "min-h-[3px] flex-1 rounded-[2px]",
            trace.outcome === "failed" ? "bg-destructive/90" : "bg-white/30",
          )}
          style={{
            height: `${Math.max(3, Math.round((trace.duration_ms / max) * 20))}px`,
          }}
        />
      ))}
    </span>
  );
};

const UserNode = ({ className }: { className?: string }) => (
  <div className={cn("flex h-full flex-col items-center", className)}>
    <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-warm-soft text-[13px] font-medium text-warm-ink">
      你
    </span>
    <span aria-hidden="true" className="mt-2 hidden w-px flex-1 bg-wire @[560px]:block" />
  </div>
);

const outcomeTone = (outcome: RunTrace["outcome"]): NodeTone =>
  outcome === "failed"
    ? "danger"
    : outcome === "sent"
      ? "success"
      : outcome === "deferred"
        ? "warning"
        : "muted";

/* ------------------------------------------------------------------ */
/* Detail body                                                         */
/* ------------------------------------------------------------------ */

const EmptyLine = () => <p className="text-xs text-muted-foreground">暂无</p>;

const InboxDetail = ({ data }: { data: InspectorOverview }) => {
  if (data.inbox_recent.length === 0) return <EmptyLine />;
  return (
    <div className="space-y-4">
      {data.inbox_recent.map((event) => (
        <div key={event.id} className="min-w-0">
          <div className="flex items-center gap-2">
            <StatusPill status={event.status} />
            <code className="min-w-0 truncate font-mono text-xs text-foreground">
              {event.event_type}
            </code>
            <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
              {timeAgo(event.created_at)}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
            <span className="min-w-0 truncate font-mono">{event.target_session_id}</span>
            {event.attempts > 0 && <span className="shrink-0">重试 {event.attempts}</span>}
          </div>
          <Collapsible className="mt-1">
            <CollapsibleTrigger className="text-[11px] text-muted-foreground hover:text-foreground">
              <ChevronRight
                size={11}
                className="transition-transform group-data-[open]:rotate-90"
              />
              payload
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-secondary p-3 font-mono text-[11px] leading-4 text-foreground">
                {jsonPreview(event.payload)}
              </pre>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      ))}
    </div>
  );
};

const TimersDetail = ({ data }: { data: InspectorOverview }) => {
  if (data.active_timers.length === 0) return <EmptyLine />;
  return (
    <div className="space-y-4">
      {data.active_timers.map((timer) => (
        <div key={timer.id}>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-heading">{statusLabel(timer.kind)}</span>
            <span className="text-[11px] text-muted-foreground">{timeUntil(timer.due_at)}</span>
            <StatusPill status={timer.status} className="ml-auto" />
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3 text-[11px] text-muted-foreground">
            <span>{formatDateTime(timer.due_at)}</span>
            {timer.note && <span className="truncate">{timer.note}</span>}
          </div>
        </div>
      ))}
    </div>
  );
};

const WorkerDetail = ({ data }: { data: InspectorOverview }) => {
  if (data.run_traces.length === 0) return <EmptyLine />;
  return (
    <div className="space-y-4">
      {data.run_traces.map((trace) => (
        <div key={trace.id}>
          <div className="flex items-center gap-2">
            <StatusPill status={trace.outcome} />
            <code className="min-w-0 truncate font-mono text-xs text-foreground">
              {trace.trigger_source}
            </code>
            <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
              {timeAgo(trace.created_at)}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
            <span>{duration(trace.duration_ms)}</span>
            <span>{trace.batched_event_count} 事件</span>
            <span>{compact(trace.tokens_used)} tokens</span>
          </div>
        </div>
      ))}
    </div>
  );
};

const MemoryDetail = ({ data }: { data: InspectorOverview }) => {
  if (data.latest_dreaming_diffs.length === 0) return <EmptyLine />;
  return (
    <div className="space-y-4">
      {data.latest_dreaming_diffs.map((diff) => (
        <div key={diff.run_id}>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <code className="min-w-0 truncate font-mono">{diff.run_id}</code>
            <span>{timeAgo(diff.created_at)}</span>
            <span className="ml-auto shrink-0">{diff.files.length} 个文件</span>
          </div>
          {diff.files.map((file) => (
            <Collapsible key={file.path} className="mt-2">
              <CollapsibleTrigger className="text-xs text-foreground hover:text-brand">
                <ChevronRight
                  size={12}
                  className="transition-transform group-data-[open]:rotate-90"
                />
                {file.path}
              </CollapsibleTrigger>
              <CollapsiblePanel className="mt-2">
                <DiffView prev={file.prev_md} next={file.next_md} className="max-h-72" />
              </CollapsiblePanel>
            </Collapsible>
          ))}
        </div>
      ))}
    </div>
  );
};

const PermissionsDetail = ({ data }: { data: InspectorOverview }) => {
  if (data.pending_approvals.length === 0) return <EmptyLine />;
  return (
    <div className="space-y-4">
      {data.pending_approvals.map((approval) => (
        <div key={approval.id}>
          <div className="flex items-center gap-2">
            <code className="min-w-0 truncate font-mono text-xs text-foreground">
              {approval.tool_name}
            </code>
            <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
              {expiryLabel(approval.expires_at)}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
            {approval.session_kind === "task" ? (
              <Link
                to={`/tasks/${approval.session_id}`}
                className="hover:text-foreground hover:underline"
              >
                任务
              </Link>
            ) : (
              <span>{SESSION_KIND_LABEL[approval.session_kind ?? ""] ?? "主对话"}</span>
            )}
            <span>· {timeAgo(approval.created_at)}</span>
            <span className="ml-auto">{formatDateTime(approval.expires_at)}</span>
          </div>
        </div>
      ))}
    </div>
  );
};

const OutboxDetail = ({ data }: { data: InspectorOverview }) => {
  if (data.outbox_recent.length === 0) return <EmptyLine />;
  return (
    <div className="space-y-4">
      {data.outbox_recent.map((card) => {
        const target = outboxTarget(card);
        return (
          <div key={card.id}>
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              {target.taskId ? (
                <Link
                  to={`/tasks/${target.taskId}`}
                  className="hover:text-foreground hover:underline"
                >
                  {target.label}
                </Link>
              ) : (
                <span>{target.label}</span>
              )}
              <span className="ml-auto">{timeAgo(card.created_at)}</span>
            </div>
            <p className="mt-1 line-clamp-2 text-xs leading-5 text-foreground">
              {messagePreview(card)}
            </p>
          </div>
        );
      })}
    </div>
  );
};

const DetailBody = ({ data, active }: { data: InspectorOverview; active: PrimitiveKey }) => {
  switch (active) {
    case "timers":
      return <TimersDetail data={data} />;
    case "inbox":
      return <InboxDetail data={data} />;
    case "worker":
      return <WorkerDetail data={data} />;
    case "memory":
      return <MemoryDetail data={data} />;
    case "permissions":
      return <PermissionsDetail data={data} />;
    case "outbox":
      return <OutboxDetail data={data} />;
  }
};

/* ------------------------------------------------------------------ */
/* Map                                                                 */
/* ------------------------------------------------------------------ */

const InspectorMap = ({
  data,
  active,
  onSelect,
}: {
  data: InspectorOverview;
  active: PrimitiveKey | null;
  onSelect: (key: PrimitiveKey) => void;
}) => {
  const lastEvent = data.inbox_recent[0];
  const nextTimer = data.active_timers[0];
  const lastRun = data.run_traces[0];
  const lastDream = data.latest_dreaming_diffs[0];
  const lastApproval = data.pending_approvals[0];
  const lastOutbox = data.outbox_recent[0];

  return (
    <div className="@container">
      <div className="grid grid-cols-1 @[560px]:grid-cols-[140px_24px_minmax(0,1fr)_24px_140px] @[560px]:grid-rows-[28px_auto_20px_auto_20px_auto_20px]">
        <GroupLabel className="mb-1.5 @[560px]:col-start-1 @[560px]:row-start-1 @[560px]:mb-0 @[560px]:self-end @[560px]:pb-1.5">
          触发
        </GroupLabel>

        <PrimitiveNode
          className="@[560px]:col-start-1 @[560px]:row-start-2"
          label={PRIMITIVES.timers}
          icon={<Clock size={14} />}
          value={String(data.active_timers.length)}
          hint={
            nextTimer
              ? `${timeUntil(nextTimer.due_at)} · ${statusLabel(nextTimer.kind)}`
              : "暂无定时"
          }
          active={active === "timers"}
          onSelect={() => onSelect("timers")}
        />

        <Wire className="@[560px]:col-start-1 @[560px]:row-start-3" />

        <PrimitiveNode
          className="@[560px]:col-start-1 @[560px]:row-start-4"
          label={PRIMITIVES.inbox}
          icon={<InboxIcon size={14} />}
          value={String(data.stats.pending_events)}
          hint={
            lastEvent ? `${lastEvent.event_type} · ${timeAgo(lastEvent.created_at)}` : "暂无事件"
          }
          meta={
            data.stats.pending_events > 0 ? <NodeStatus tone="warning" text="待处理" /> : undefined
          }
          active={active === "inbox"}
          onSelect={() => onSelect("inbox")}
        />

        <Wire
          axis="y-to-x"
          className="@[560px]:col-start-2 @[560px]:row-start-4"
          live={data.stats.pending_events > 0 ? "brand" : undefined}
        />

        <GroupLabel className="mt-4 mb-1.5 @[560px]:col-start-3 @[560px]:row-start-1 @[560px]:mt-0 @[560px]:mb-0 @[560px]:self-end @[560px]:pb-1.5">
          运行
        </GroupLabel>

        <PrimitiveNode
          className="@[560px]:col-start-3 @[560px]:row-start-4"
          label={PRIMITIVES.worker}
          icon={<Activity size={14} />}
          value={lastRun ? duration(lastRun.duration_ms) : "—"}
          hint={
            lastRun
              ? `${lastRun.trigger_source} · ${lastRun.batched_event_count} 事件 · ${compact(lastRun.tokens_used)} tokens`
              : "暂无运行"
          }
          meta={
            lastRun ? (
              <NodeStatus
                dark
                tone={outcomeTone(lastRun.outcome)}
                text={statusLabel(lastRun.outcome)}
              />
            ) : undefined
          }
          footer={<Sparkline traces={data.run_traces} />}
          active={active === "worker"}
          onSelect={() => onSelect("worker")}
          dark
        />

        <Wire className="@[560px]:col-start-3 @[560px]:row-start-5" dir="up" />

        <div className="grid grid-cols-2 gap-x-3 @[560px]:col-start-3 @[560px]:row-start-6 @[560px]:pb-4">
          <Fork />
          <PrimitiveNode
            label={PRIMITIVES.memory}
            icon={<BookOpen size={14} />}
            value={String(data.stats.memory_files)}
            hint={
              lastDream
                ? `${timeAgo(lastDream.created_at)} · ${lastDream.files.length} 个文件`
                : "暂无整理"
            }
            active={active === "memory"}
            onSelect={() => onSelect("memory")}
          />
          <PrimitiveNode
            label={PRIMITIVES.permissions}
            icon={<ShieldCheck size={14} />}
            value={String(data.stats.pending_approvals)}
            hint={
              lastApproval
                ? `${lastApproval.tool_name} · ${timeAgo(lastApproval.created_at)}`
                : "暂无审批"
            }
            meta={
              data.stats.pending_approvals > 0 ? (
                <NodeStatus tone="warning" text="待审批" />
              ) : undefined
            }
            active={active === "permissions"}
            onSelect={() => onSelect("permissions")}
          />
        </div>

        <Wire
          axis="y-to-x"
          className="@[560px]:col-start-4 @[560px]:row-start-4"
          live={data.stats.pending_outbox > 0 ? "brand" : undefined}
        />

        <GroupLabel className="mt-4 mb-1.5 @[560px]:col-start-5 @[560px]:row-start-1 @[560px]:mt-0 @[560px]:mb-0 @[560px]:self-end @[560px]:pb-1.5">
          输出
        </GroupLabel>

        <PrimitiveNode
          className="@[560px]:col-start-5 @[560px]:row-start-4"
          label={PRIMITIVES.outbox}
          icon={<Send size={14} />}
          value={String(data.stats.pending_outbox)}
          hint={lastOutbox ? messagePreview(lastOutbox) : "暂无投递"}
          meta={
            data.stats.pending_outbox > 0 ? <NodeStatus tone="warning" text="待投递" /> : undefined
          }
          active={active === "outbox"}
          onSelect={() => onSelect("outbox")}
        />

        <Wire className="@[560px]:col-start-5 @[560px]:row-start-5" />

        <UserNode className="@[560px]:col-start-5 @[560px]:row-start-6" />

        <LoopUp className="@[560px]:col-start-1 @[560px]:row-span-2 @[560px]:row-start-5" />

        <div
          aria-hidden="true"
          className="hidden @[560px]:col-span-5 @[560px]:col-start-1 @[560px]:row-start-7 @[560px]:block"
        >
          <span className="mx-16 block h-px bg-wire" />
        </div>
      </div>
    </div>
  );
};

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export const InspectorPage = ({ embedded = false }: { embedded?: boolean }) => {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const selfBootstrap = useSelfBootstrap();
  const { viewMemberId, isCareView } = useCare();
  const isAdmin = selfBootstrap.data?.me.role === "admin";
  const [active, setActive] = useState<PrimitiveKey | null>("worker");
  const detailRef = useRef<HTMLElement>(null);

  const overview = useQuery({
    queryKey: scopedKey("inspector", viewMemberId),
    queryFn: () => api.inspector(20),
    enabled: Boolean(isAdmin),
    refetchInterval: 15_000,
  });

  const trigger = useMutation({
    mutationFn: api.triggerDreaming,
    onSuccess: (result) => {
      toast(result.workflow_id ? "Dreaming 已开始" : "Dreaming 已触发", "success");
      void queryClient.invalidateQueries({ queryKey: scopedKey("inspector", viewMemberId) });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "触发失败", "error"),
  });

  const select = (key: PrimitiveKey) => {
    if (active === key) {
      setActive(null);
      return;
    }
    setActive(key);
    window.requestAnimationFrame(() =>
      detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }),
    );
  };

  const data = overview.data;

  const content = (
    <>
      {embedded ? (
        !isCareView && (
          <div className="mb-3 flex justify-end">
            <Button
              variant="secondary"
              size="sm"
              disabled={trigger.isPending}
              onClick={() => trigger.mutate()}
            >
              {trigger.isPending ? <Spinner /> : <Moon size={14} />} Dreaming
            </Button>
          </div>
        )
      ) : (
        <PageHeader
          title="透明视界"
          actions={
            !isCareView ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={trigger.isPending}
                onClick={() => trigger.mutate()}
              >
                {trigger.isPending ? <Spinner /> : <Moon size={14} />} Dreaming
              </Button>
            ) : undefined
          }
        />
      )}

      {overview.isPending && (
        <div className="flex justify-center py-20">
          <Spinner className="text-muted-foreground/50" />
        </div>
      )}

      {overview.isError && (
        <EmptyState
          title="暂时读不到运行状态"
          action={
            <Button variant="secondary" size="sm" onClick={() => void overview.refetch()}>
              重试
            </Button>
          }
        />
      )}

      {data && (
        <>
          <InspectorMap data={data} active={active} onSelect={select} />

          {active && (
            <section
              ref={detailRef}
              id="inspector-detail"
              aria-labelledby="inspector-detail-title"
              className="today-card mt-6 mb-4 rounded-[20px] p-4"
            >
              <div className="mb-3 flex items-center gap-2.5">
                <h2 id="inspector-detail-title" className="text-[13px] font-medium text-heading">
                  {PRIMITIVES[active]}
                </h2>
                <span className="text-[11px] text-muted-foreground">
                  {detailCount(data, active)}
                </span>
                <button
                  type="button"
                  aria-label="收起"
                  onClick={() => setActive(null)}
                  className="-mr-1 ml-auto flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                >
                  <X size={14} />
                </button>
              </div>
              <div key={active} className="animate-rise">
                <DetailBody data={data} active={active} />
              </div>
            </section>
          )}
        </>
      )}
    </>
  );

  if (embedded) return <div>{content}</div>;
  return <div className="h-full min-h-0 overflow-y-auto px-4 py-2 md:px-5">{content}</div>;
};
