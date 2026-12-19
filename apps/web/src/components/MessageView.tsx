import type { MessagePart, OutboxMessage } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, CircleHelp, ListChecks, Paperclip, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { scopedKey, useCare } from "../lib/care";
import { emitChatDraft } from "../lib/handoff";
import { DESKTOP_MEDIA_QUERY } from "../lib/shell-actions";
import { cn, firstLine, formatDateTime, shortPath } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Markdown } from "./Markdown";
import { useToast } from "./toast";
import { Spinner, StatusPill } from "./ui";

const TextPart = ({ part }: { part: Extract<MessagePart, { type: "text" }> }) => {
  const sources = part.source_thread_ids ?? [];
  return (
    <div className="min-w-0">
      <Markdown content={part.text} className="text-[15px] leading-[22px]" />
      {sources.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
          <Link
            to={`/corridor/${encodeURIComponent(sources[0]!)}`}
            className="hover:text-foreground hover:underline"
          >
            来源 {sources.length > 1 ? `+${sources.length - 1}` : ""}
          </Link>
        </div>
      )}
    </div>
  );
};

const TaskStatusPart = ({ part }: { part: Extract<MessagePart, { type: "task_status" }> }) => {
  const { isCareView } = useCare();
  const showStatus = part.status === "running" || part.status === "waiting_approval";
  const href = `/tasks/${encodeURIComponent(part.task_id)}`;
  return (
    <div className="space-y-1.5 py-0.5">
      {part.attachment && (
        <Link
          className="flex min-w-0 items-center gap-2 text-sm text-heading hover:text-brand"
          to={`/memories?path=${encodeURIComponent(part.attachment.path)}`}
        >
          <Paperclip size={15} className="shrink-0" />
          <span className="truncate">{part.attachment.name}</span>
        </Link>
      )}
      <Link
        to={href}
        className="group flex items-start gap-3 rounded-2xl bg-muted/75 px-3.5 py-3 transition-colors hover:bg-muted"
      >
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-xl bg-white text-muted-foreground shadow-soft">
          <ListChecks size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] leading-5 font-medium text-heading group-hover:text-brand">
            {part.title}
          </div>
          {part.summary && (
            <p className="mt-1 line-clamp-2 text-[13px] leading-[18px] text-muted-foreground">
              {part.summary}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {showStatus && <StatusPill status={part.status} />}
          <ChevronRight
            size={15}
            className="text-muted-foreground/70 transition-transform group-hover:translate-x-0.5"
          />
        </div>
      </Link>
      <Link
        to={href}
        className="inline-flex items-center gap-1 pl-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
      >
        <Sparkles size={11} className="shrink-0 text-warm" />
        <span className="truncate">
          来自任务：{part.title} · {isCareView ? "查看详情" : "继续追问"}
        </span>
        <ChevronRight size={11} className="shrink-0" />
      </Link>
    </div>
  );
};

const BriefingPart = ({ part }: { part: Extract<MessagePart, { type: "briefing" }> }) => {
  const navigate = useNavigate();
  const { isCareView } = useCare();
  const openPrompt = (prompt: string) => {
    emitChatDraft(prompt);
    if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) {
      navigate("/chat?draft=1");
    }
  };
  return (
    <div className="py-0.5">
      <div className="mb-2 flex items-baseline gap-2">
        <span className="text-[14px] font-medium text-heading">晨间简报</span>
        <span className="text-[11px] text-muted-foreground">{part.date}</span>
      </div>
      <div className="space-y-2">
        {part.highlights.length > 0 ? (
          <ul className="space-y-1.5">
            {part.highlights.map((line, index) => (
              <li
                key={`${index}-${line}`}
                className="flex gap-2.5 text-[14px] leading-5 text-foreground"
              >
                <span className="mt-2 size-1.5 shrink-0 rounded-full bg-warm" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">—</p>
        )}
        {part.pending_reminders.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {part.pending_reminders.map((item) =>
              isCareView ? (
                <span
                  key={item.title}
                  className="inline-flex h-[30px] items-center rounded-full border border-border-strong bg-secondary px-3 text-xs text-foreground"
                >
                  {item.title}
                </span>
              ) : (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => openPrompt(item.suggested_prompt)}
                  className="inline-flex h-[30px] items-center rounded-full border border-border-strong bg-secondary px-3 text-xs text-foreground transition-colors hover:bg-brand-soft hover:text-info"
                >
                  {item.title}
                </button>
              ),
            )}
          </div>
        )}
      </div>
    </div>
  );
};

const MemoryUpdatePart = ({
  part,
  taskId,
}: {
  part: Extract<MessagePart, { type: "memory_update" }>;
  taskId: string | null;
}) => (
  <div className="flex flex-col gap-1">
    {part.paths.map((path) => (
      <Link
        key={path}
        to={`/memories?path=${encodeURIComponent(path)}${taskId ? "&diff=" + encodeURIComponent(taskId) : ""}`}
        className="inline-flex w-fit max-w-full items-center gap-1 text-[11px] wrap-anywhere text-muted-foreground transition-colors hover:text-foreground"
      >
        <Sparkles size={12} className="shrink-0 text-warm" />
        <span>
          记忆已更新：{shortPath(path)}
          {taskId && " · 查看差异"}
        </span>
        <ChevronRight size={12} className="shrink-0" />
      </Link>
    ))}
  </div>
);

const QuestionPart = ({ part }: { part: Extract<MessagePart, { type: "question" }> }) => (
  <div className="py-0.5">
    <div className="flex items-start gap-2">
      <CircleHelp size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
      <p className="text-[14px] leading-5 text-foreground">{part.text}</p>
    </div>
    {part.options && part.options.length > 0 && (
      <div className="mt-2 flex flex-wrap gap-1.5 pl-6">
        {part.options.map((option) => (
          <span
            key={option}
            className="inline-flex h-[30px] items-center rounded-full border border-border-strong px-3 text-xs text-muted-foreground"
          >
            {option}
          </span>
        ))}
      </div>
    )}
  </div>
);

const ApprovalPart = ({ part }: { part: Extract<MessagePart, { type: "approval_request" }> }) => {
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(part.editable_fields.map((field) => [field.key, field.value])),
  );
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { viewMemberId, isCareView } = useCare();
  const resolved = part.status !== "pending";

  const mutation = useMutation({
    mutationFn: (decision: "approve" | "reject") =>
      api.resolveApproval(part.approval_id, {
        decision,
        ...(decision === "approve" ? { edited_params: fields } : {}),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (_result, decision) => {
      toast(decision === "approve" ? "已批准" : "已拒绝", "success");
      void queryClient.invalidateQueries({ queryKey: scopedKey("chat", viewMemberId) });
      void queryClient.invalidateQueries({ queryKey: scopedKey("tasks", viewMemberId) });
      void queryClient.invalidateQueries({ queryKey: scopedKey("inspector", viewMemberId) });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "提交失败", "error"),
  });

  return (
    <div className="py-0.5">
      <div className="mb-2.5 flex items-center gap-2">
        <span className="text-[14px] font-medium text-heading">需要你的确认</span>
        <code className="font-mono text-[11px] text-muted-foreground">{part.tool_name}</code>
        <StatusPill status={part.status} className="ml-auto" />
      </div>
      <div className="space-y-2.5">
        {part.editable_fields.map((field) => (
          <div key={field.key}>
            <Label className="mb-1" htmlFor={`approval-field-${field.key}`}>
              {field.label}
            </Label>
            {field.type === "textarea" ? (
              <Textarea
                id={`approval-field-${field.key}`}
                className="min-h-24 bg-muted"
                value={fields[field.key] ?? ""}
                disabled={resolved || isCareView || mutation.isPending}
                onChange={(event) =>
                  setFields((current) => ({ ...current, [field.key]: event.target.value }))
                }
              />
            ) : (
              <Input
                id={`approval-field-${field.key}`}
                className="bg-muted"
                type={field.type === "datetime" ? "datetime-local" : "text"}
                value={fields[field.key] ?? ""}
                disabled={resolved || isCareView || mutation.isPending}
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
              {part.status === "approved" && "已批准。"}
              {part.status === "rejected" && "已拒绝。"}
              {part.status === "expired" && "已过期。"}
            </p>
          ) : isCareView ? (
            <span className="ml-auto text-[11px] text-muted-foreground">
              {formatDateTime(part.expires_at)}
            </span>
          ) : (
            <>
              <Button
                variant="brand"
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
              <span className="ml-auto text-[11px] text-muted-foreground">
                {formatDateTime(part.expires_at)}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

const PartView = ({ part, message }: { part: MessagePart; message: OutboxMessage }) => {
  switch (part.type) {
    case "text":
      return <TextPart part={part} />;
    case "task_status":
      return <TaskStatusPart part={part} />;
    case "approval_request":
      return <ApprovalPart part={part} />;
    case "briefing":
      return <BriefingPart part={part} />;
    case "memory_update":
      return (
        <MemoryUpdatePart
          part={part}
          taskId={
            message.lineage.trigger_source === "memory_import"
              ? message.target_channel.slice(5)
              : null
          }
        />
      );
    case "question":
      return <QuestionPart part={part} />;
  }
};

export const MessageView = ({
  message,
  className,
}: {
  message: OutboxMessage;
  className?: string;
}) => (
  <div className={cn("space-y-3", className)}>
    {message.parts.map((part, index) => (
      <PartView key={`${part.type}-${index}`} part={part} message={message} />
    ))}
  </div>
);

export const messagePreview = (message: OutboxMessage): string => {
  for (const part of message.parts) {
    if (part.type === "text") return firstLine(part.text.replaceAll(/[#*`>]/g, ""), 80);
    if (part.type === "task_status") {
      return `${part.title} · ${firstLine(part.summary, 50)}`;
    }
    if (part.type === "approval_request") return `待确认：${part.tool_name}`;
    if (part.type === "briefing") return part.highlights[0] ?? "晨间简报";
    if (part.type === "question") return firstLine(part.text, 80);
  }
  return "（无内容）";
};
