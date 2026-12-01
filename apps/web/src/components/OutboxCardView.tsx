import type { OutboxCard } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ListChecks, X } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { cn, firstLine, formatDateTime, shortPath } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground/50">
          {sources.length > 0 && (
            <Link
              to={`/corridor/${encodeURIComponent(sources[0]!)}`}
              className="hover:text-foreground hover:underline"
            >
              来源 {sources.length > 1 ? `+${sources.length - 1}` : ""}
            </Link>
          )}
          {memoryPaths.map((path) => (
            <Link
              key={path}
              to={`/memories?path=${encodeURIComponent(path)}`}
              className="hover:text-foreground hover:underline"
            >
              {shortPath(path)}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
};

const TaskPortal = ({ card }: { card: TaskCard }) => (
  <Link to={`/tasks/${encodeURIComponent(card.payload.task_id)}`} className="group block py-1">
    <div className="flex items-start gap-3">
      <ListChecks size={16} className="mt-0.5 shrink-0 text-muted-foreground/50" />
      <div className="min-w-0 flex-1">
        <div className="text-[15px] font-semibold text-heading">{card.payload.title}</div>
        {card.payload.summary && (
          <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-muted-foreground">
            {card.payload.summary}
          </p>
        )}
      </div>
      <StatusPill status={card.payload.status} className="shrink-0 pt-0.5" />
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
    <div className="py-1">
      <div className="mb-2 flex items-baseline gap-2">
        <span className="text-[14px] font-semibold text-heading">晨间简报</span>
        <span className="text-[11px] text-muted-foreground/50">{card.payload.date}</span>
      </div>
      <div className="space-y-2">
        {card.payload.highlights.length > 0 ? (
          <ul className="space-y-1.5">
            {card.payload.highlights.map((line, index) => (
              <li
                key={`${index}-${line}`}
                className="flex gap-3 text-[14px] leading-6 text-foreground/80"
              >
                <span className="mt-2 size-1 shrink-0 rounded-full bg-warm" />
                {line}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">—</p>
        )}
        {card.payload.pending_reminders.length > 0 && (
          <div className="space-y-0.5 pt-1">
            {card.payload.pending_reminders.map((item) => (
              <button
                key={item.title}
                type="button"
                onClick={() => openPrompt(item.suggested_prompt)}
                className="block w-full text-left text-sm text-foreground/70 transition-colors hover:text-foreground"
              >
                {item.title}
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
      toast(decision === "approve" ? "已批准" : "已拒绝", "success");
      void queryClient.invalidateQueries({ queryKey: ["chat"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["inspector"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "提交失败", "error"),
  });

  return (
    <div className="py-1">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-[14px] font-semibold text-heading">需要你的确认</span>
        <code className="font-mono text-[11px] text-muted-foreground/60">
          {card.payload.tool_name}
        </code>
        <StatusPill status={card.payload.status} className="ml-auto" />
      </div>
      <div className="space-y-2">
        {card.payload.editable_fields.map((field) => (
          <div key={field.key}>
            <Label className="mb-1" htmlFor={`approval-field-${field.key}`}>
              {field.label}
            </Label>
            {field.type === "textarea" ? (
              <Textarea
                id={`approval-field-${field.key}`}
                className="min-h-24 bg-white/70"
                value={fields[field.key] ?? ""}
                disabled={resolved || mutation.isPending}
                onChange={(event) =>
                  setFields((current) => ({ ...current, [field.key]: event.target.value }))
                }
              />
            ) : (
              <Input
                id={`approval-field-${field.key}`}
                className="bg-white/70"
                type={field.type === "datetime" ? "datetime-local" : "text"}
                value={fields[field.key] ?? ""}
                disabled={resolved || mutation.isPending}
                onChange={(event) =>
                  setFields((current) => ({ ...current, [field.key]: event.target.value }))
                }
              />
            )}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {resolved ? (
            <p className="text-xs text-muted-foreground">
              {card.payload.status === "approved" && "已批准。"}
              {card.payload.status === "rejected" && "已拒绝。"}
              {card.payload.status === "expired" && "已过期。"}
            </p>
          ) : (
            <>
              <Button
                size="sm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("approve")}
              >
                {mutation.isPending ? <Spinner /> : <Check size={14} />} 批准
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("reject")}
              >
                <X size={14} /> 拒绝
              </Button>
              <span className="ml-auto text-[11px] text-muted-foreground/40">
                {formatDateTime(card.payload.expires_at)}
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
      return <div className={cn("text-sm text-muted-foreground", className)}>未知卡片</div>;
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
