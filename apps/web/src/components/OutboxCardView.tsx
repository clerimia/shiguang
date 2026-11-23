import type { OutboxCard } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  BookOpen,
  CalendarDays,
  Check,
  Clock3,
  ListChecks,
  Mail,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { cn, firstLine, formatDateTime, shortPath } from "../lib/utils";
import { Markdown } from "./Markdown";
import { useToast } from "./toast";
import { Spinner, StatusPill } from "./ui";

type DeferCard = Extract<OutboxCard, { render_type: "defer_approval_form" }>;
type TaskCard = Extract<OutboxCard, { render_type: "task_portal_card" }>;
type BriefingCard = Extract<OutboxCard, { render_type: "briefing_card" }>;
type TextCard = Extract<OutboxCard, { render_type: "text_bubble" }>;

const TextBubble = ({ card }: { card: TextCard }) => {
  const sources = card.payload.source_thread_ids ?? [];
  const memoryPaths = card.payload.updated_memory_paths ?? [];
  return (
    <div className="min-w-0">
      <Markdown content={card.payload.markdown} className="text-[15px] leading-7" />
      {(sources.length > 0 || memoryPaths.length > 0) && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {sources.length > 0 && (
            <Link
              to={`/corridor/${encodeURIComponent(sources[0]!)}`}
              className="chip bg-paper-deep text-ink-mute transition-colors hover:text-ink"
            >
              <BookOpen size={11} />
              来源线索 {sources.length > 1 ? `+${sources.length - 1}` : ""}
            </Link>
          )}
          {memoryPaths.map((path) => (
            <Link
              key={path}
              to={`/memories?path=${encodeURIComponent(path)}`}
              className="chip bg-moss-wash text-moss transition-opacity hover:opacity-80"
            >
              <Sparkles size={11} />
              {shortPath(path)}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
};

const TaskPortal = ({ card }: { card: TaskCard }) => (
  <Link
    to={`/tasks/${encodeURIComponent(card.payload.task_id)}`}
    className="group block rounded-2xl border border-line bg-paper/70 p-4 transition-all hover:border-line-strong hover:bg-paper-card"
  >
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-amber-wash text-amber">
          <ListChecks size={14} />
        </span>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-ink">{card.payload.title}</div>
          <p className="mt-1 line-clamp-2 text-xs leading-5 text-ink-mute">
            {card.payload.summary || "任务已创建，正在后台处理。"}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <StatusPill status={card.payload.status} />
        <ArrowUpRight
          size={14}
          className="text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
        />
      </div>
    </div>
  </Link>
);

const Briefing = ({ card }: { card: BriefingCard }) => {
  const navigate = useNavigate();
  const openPrompt = (prompt: string) => {
    sessionStorage.setItem("shiguang:chat-draft", prompt);
    navigate("/chat?draft=1");
  };
  return (
    <div className="overflow-hidden rounded-2xl border border-amber-soft/80 bg-[linear-gradient(140deg,#fffaf0,#f8efe0)]">
      <div className="flex items-center gap-2 border-b border-amber-soft/60 px-4 py-3">
        <CalendarDays size={15} className="text-amber" />
        <span className="text-sm font-medium text-ink">晨间简报</span>
        <span className="ml-auto text-[11px] text-ink-faint">{card.payload.date}</span>
      </div>
      <div className="space-y-3 px-4 py-3.5">
        {card.payload.highlights.length > 0 ? (
          <ul className="space-y-1.5">
            {card.payload.highlights.map((line, index) => (
              <li key={`${index}-${line}`} className="flex gap-2 text-sm leading-6 text-ink-soft">
                <span className="mt-2 size-1 shrink-0 rounded-full bg-amber" />
                {line}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-ink-mute">今天没有需要特别提醒的事。</p>
        )}
        {card.payload.pending_reminders.length > 0 && (
          <div className="space-y-1.5 border-t border-amber-soft/60 pt-3">
            <div className="text-[11px] tracking-wider text-ink-mute uppercase">悬而未决</div>
            {card.payload.pending_reminders.map((item) => (
              <button
                key={item.title}
                type="button"
                onClick={() => openPrompt(item.suggested_prompt)}
                className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-sm text-ink-soft transition-colors hover:bg-amber-wash/60"
              >
                <span>{item.title}</span>
                <ArrowUpRight size={13} className="shrink-0 text-ink-faint" />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const DeferApproval = ({ card }: { card: DeferCard }) => {
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(card.payload.editable_fields.map((field) => [field.key, field.value])),
  );
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const resolved = card.payload.status !== "pending";

  const mutation = useMutation({
    mutationFn: (decision: "approve" | "reject") =>
      api.resolveApproval(card.payload.approval_id, {
        decision,
        ...(decision === "approve" ? { edited_params: fields } : {}),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (_result, decision) => {
      toast(decision === "approve" ? "已批准，拾光继续执行" : "已拒绝", "success");
      void queryClient.invalidateQueries({ queryKey: ["chat"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["inspector"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "提交失败", "error"),
  });

  return (
    <div className="overflow-hidden rounded-2xl border border-amber-soft bg-amber-wash/40">
      <div className="flex items-center gap-2 border-b border-amber-soft/70 px-4 py-3">
        <ShieldCheck size={15} className="text-amber" />
        <span className="text-sm font-medium text-ink">需要你的确认</span>
        <span className="ml-auto">
          <StatusPill status={card.payload.status} />
        </span>
      </div>
      <div className="space-y-3 px-4 py-4">
        <div className="flex items-center gap-1.5 text-xs text-ink-mute">
          <Mail size={12} />
          对外发送 · <code className="rounded bg-paper-card/70 px-1">{card.payload.tool_name}</code>
        </div>
        {card.payload.editable_fields.map((field) => (
          <label key={field.key} className="block">
            <span className="label">{field.label}</span>
            {field.type === "textarea" ? (
              <textarea
                className="input min-h-28 resize-y bg-paper-card/80"
                value={fields[field.key] ?? ""}
                disabled={resolved || mutation.isPending}
                onChange={(event) =>
                  setFields((current) => ({ ...current, [field.key]: event.target.value }))
                }
              />
            ) : (
              <input
                className="input bg-paper-card/80"
                type={field.type === "datetime" ? "datetime-local" : "text"}
                value={fields[field.key] ?? ""}
                disabled={resolved || mutation.isPending}
                onChange={(event) =>
                  setFields((current) => ({ ...current, [field.key]: event.target.value }))
                }
              />
            )}
          </label>
        ))}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {resolved ? (
            <p className="text-xs text-ink-mute">
              {card.payload.status === "approved" && "已批准，拾光会继续完成后续步骤。"}
              {card.payload.status === "rejected" && "已拒绝，拾光不会执行这次操作。"}
              {card.payload.status === "expired" && "审批已过期，未执行任何操作。"}
            </p>
          ) : (
            <>
              <button
                type="button"
                className="btn-primary"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("approve")}
              >
                {mutation.isPending ? <Spinner /> : <Check size={15} />} 批准并继续
              </button>
              <button
                type="button"
                className="btn-ghost"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("reject")}
              >
                <X size={15} /> 拒绝
              </button>
              <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-ink-faint">
                <Clock3 size={11} />
                {formatDateTime(card.payload.expires_at)} 前有效
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export const OutboxCardView = ({ card, className }: { card: OutboxCard; className?: string }) => {
  switch (card.render_type) {
    case "text_bubble":
      return <TextBubble card={card} />;
    case "task_portal_card":
      return <TaskPortal card={card} />;
    case "briefing_card":
      return <Briefing card={card} />;
    case "defer_approval_form":
      return <DeferApproval card={card} />;
    default:
      return <div className={cn("text-sm text-ink-mute", className)}>未知卡片</div>;
  }
};

export const cardPreview = (card: OutboxCard): string => {
  switch (card.render_type) {
    case "text_bubble":
      return firstLine(card.payload.markdown.replaceAll(/[#*`>]/g, ""), 80);
    case "task_portal_card":
      return `${card.payload.title} · ${firstLine(card.payload.summary, 50)}`;
    case "defer_approval_form":
      return `待确认：${card.payload.tool_name}`;
    case "briefing_card":
      return card.payload.highlights[0] ?? "晨间简报";
  }
};
