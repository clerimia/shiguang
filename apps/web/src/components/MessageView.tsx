import type { MessagePart, OutboxMessage } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, CircleHelp, ListChecks, X } from "lucide-react";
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

const TextPart = ({ part }: { part: Extract<MessagePart, { type: "text" }> }) => {
  const sources = part.source_thread_ids ?? [];
  return (
    <div className="min-w-0">
      <Markdown content={part.text} className="text-[15px] leading-7" />
      {sources.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground/50">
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

const TaskStatusPart = ({ part }: { part: Extract<MessagePart, { type: "task_status" }> }) => (
  <Link to={`/tasks/${encodeURIComponent(part.task_id)}`} className="group block py-1">
    <div className="flex items-start gap-3">
      <ListChecks size={16} className="mt-0.5 shrink-0 text-muted-foreground/50" />
      <div className="min-w-0 flex-1">
        <div className="text-[15px] font-semibold text-heading">{part.title}</div>
        {part.summary && (
          <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-muted-foreground">
            {part.summary}
          </p>
        )}
      </div>
      <StatusPill status={part.status} className="shrink-0 pt-0.5" />
    </div>
  </Link>
);

const BriefingPart = ({ part }: { part: Extract<MessagePart, { type: "briefing" }> }) => {
  const navigate = useNavigate();
  const openPrompt = (prompt: string) => {
    sessionStorage.setItem("shiguang:chat-draft", prompt);
    navigate("/chat?draft=1");
  };
  return (
    <div className="py-1">
      <div className="mb-2 flex items-baseline gap-2">
        <span className="text-[14px] font-semibold text-heading">晨间简报</span>
        <span className="text-[11px] text-muted-foreground/50">{part.date}</span>
      </div>
      <div className="space-y-2">
        {part.highlights.length > 0 ? (
          <ul className="space-y-1.5">
            {part.highlights.map((line, index) => (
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
        {part.pending_reminders.length > 0 && (
          <div className="space-y-0.5 pt-1">
            {part.pending_reminders.map((item) => (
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

const MemoryUpdatePart = ({ part }: { part: Extract<MessagePart, { type: "memory_update" }> }) => (
  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground/50">
    {part.paths.map((path) => (
      <Link
        key={path}
        to={`/memories?path=${encodeURIComponent(path)}`}
        className="hover:text-foreground hover:underline"
      >
        {shortPath(path)}
      </Link>
    ))}
  </div>
);

const QuestionPart = ({ part }: { part: Extract<MessagePart, { type: "question" }> }) => (
  <div className="py-1">
    <div className="flex items-start gap-2">
      <CircleHelp size={15} className="mt-0.5 shrink-0 text-muted-foreground/50" />
      <p className="text-[14px] leading-6 text-foreground/85">{part.text}</p>
    </div>
    {part.options && part.options.length > 0 && (
      <div className="mt-2 flex flex-wrap gap-2 pl-6">
        {part.options.map((option) => (
          <span
            key={option}
            className="rounded-full border border-border px-3 py-1 text-[12px] text-muted-foreground"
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
        <code className="font-mono text-[11px] text-muted-foreground/60">{part.tool_name}</code>
        <StatusPill status={part.status} className="ml-auto" />
      </div>
      <div className="space-y-2">
        {part.editable_fields.map((field) => (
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
              {part.status === "approved" && "已批准。"}
              {part.status === "rejected" && "已拒绝。"}
              {part.status === "expired" && "已过期。"}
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
                {formatDateTime(part.expires_at)}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

const PartView = ({ part }: { part: MessagePart }) => {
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
      return <MemoryUpdatePart part={part} />;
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
      <PartView key={`${part.type}-${index}`} part={part} />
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
