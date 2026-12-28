import type { ArtifactRevision, MessagePart, OutboxMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ListChecks,
  Sparkles,
  X,
} from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api } from "../lib/api";
import { artifactPath, artifactVersionQuery } from "../lib/artifact-api";
import { dedupeArtifactRefs } from "../lib/chat-timeline";
import { emitChatDraft } from "../lib/handoff";
import { DESKTOP_MEDIA_QUERY } from "../lib/shell-actions";
import {
  artifactTypeDotClass,
  cn,
  firstLine,
  formatBytes,
  formatDateTime,
  riskDotClass,
  shortPath,
} from "../lib/utils";
import { BrowserHandoffView } from "./BrowserHandoffView";
import { Markdown } from "./Markdown";
import { useToast } from "./toast";
import { Spinner, StatusPill } from "./ui";

const MODEL_UNAVAILABLE_PATTERN =
  /模型(?:不可用|认证失败|服务|密钥)|请配置模型|余额不足|额度不足|这次没能完成|今日用量已达上限/i;

const TextPart = ({ part }: { part: Extract<MessagePart, { type: "text" }> }) => {
  const sources = part.source_moment_ids ?? [];
  const artifactRefs = dedupeArtifactRefs(part.source_artifact_refs);
  const modelUnavailable = MODEL_UNAVAILABLE_PATTERN.test(part.text);
  return (
    <div className="min-w-0">
      <Markdown content={part.text} className="text-[15px] leading-[22px]" />
      {(sources.length > 0 || artifactRefs.length > 0 || modelUnavailable) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
          {sources.length > 0 && (
            <Link
              to={`/stream/moments/${encodeURIComponent(sources[0]!)}`}
              className="hover:text-foreground hover:underline"
            >
              来源 {sources.length > 1 ? `+${sources.length - 1}` : ""}
            </Link>
          )}
          {artifactRefs.length > 0 && (
            <Link
              to={artifactPath(artifactRefs[0]!.artifact_id, artifactRefs[0]!.version)}
              className="hover:text-foreground hover:underline"
            >
              引用交付 {artifactRefs.length > 1 ? `+${artifactRefs.length - 1}` : ""}
            </Link>
          )}
          {modelUnavailable && (
            <Link
              to="/settings?section=model"
              className="text-info hover:text-foreground hover:underline"
            >
              修复模型
            </Link>
          )}
        </div>
      )}
    </div>
  );
};

const TaskStatusPart = ({ part }: { part: Extract<MessagePart, { type: "task_status" }> }) => {
  const showStatus = part.status === "running" || part.status === "waiting";
  const modelUnavailable = MODEL_UNAVAILABLE_PATTERN.test(part.summary);
  const href = `/tasks/${encodeURIComponent(part.task_id)}`;
  const artifactHrefValue = part.artifact_ref
    ? artifactPath(part.artifact_ref.artifact_id, part.artifact_ref.version)
    : null;
  return (
    <div className="space-y-1.5 py-0.5">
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
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-1">
        <Link
          to={href}
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <Sparkles size={11} className="shrink-0 text-warm" />
          <span className="truncate">来自任务：{part.title} · 继续追问</span>
          <ChevronRight size={11} className="shrink-0" />
        </Link>
        {artifactHrefValue && (
          <Link
            to={artifactHrefValue}
            className="inline-flex items-center gap-1 text-[11px] text-info transition-colors hover:underline"
          >
            查看交付
            <ChevronRight size={11} className="shrink-0" />
          </Link>
        )}
        {modelUnavailable && (
          <Link
            to="/settings?section=model"
            className="inline-flex items-center gap-1 text-[11px] text-info transition-colors hover:underline"
          >
            修复模型
            <ChevronRight size={11} className="shrink-0" />
          </Link>
        )}
      </div>
    </div>
  );
};

const ArtifactPartPreview = ({
  rev,
  title,
}: {
  rev: ArtifactRevision | undefined;
  title?: string;
}) => {
  if (!rev) return null;
  if (rev.mime_type.startsWith("image/") && rev.download_url) {
    return (
      <div className="px-3.5 pb-3">
        <img
          src={rev.download_url}
          alt={title ?? "交付图片"}
          className="max-h-48 rounded-xl object-contain"
        />
      </div>
    );
  }
  if (!rev.content_text) {
    return (
      <div className="px-3.5 pb-3 text-xs text-muted-foreground tabular-nums">
        {rev.mime_type} · {formatBytes(rev.size_bytes)}
      </div>
    );
  }
  const snippet = rev.content_text.slice(0, 480);
  return (
    <pre className="mx-3.5 mb-3 max-h-44 overflow-auto rounded-xl bg-primary px-3 py-2 font-mono text-[12px] leading-5 text-primary-foreground">
      {snippet}
      {rev.content_text.length > 480 ? "\n…" : ""}
    </pre>
  );
};

const ArtifactPart = ({ part }: { part: Extract<MessagePart, { type: "artifact" }> }) => {
  const [open, setOpen] = useState(false);
  const detail = useQuery({
    ...artifactVersionQuery(part.artifact_id, part.version),
    staleTime: 30_000,
    enabled: open,
  });
  const current = open ? detail.data : undefined;
  const summary = current?.summary ?? part.summary;
  const href = artifactPath(part.artifact_id, part.version);
  return (
    <div className="rounded-2xl bg-muted/65 transition-colors">
      <div className="flex items-start gap-2 pr-2">
        <Link
          to={href}
          className="group flex min-w-0 flex-1 items-start gap-2.5 px-3.5 py-3 hover:opacity-90"
        >
          <span
            aria-hidden="true"
            className={cn(
              "mt-[7px] size-2 shrink-0 rounded-full",
              artifactTypeDotClass(current?.type ?? part.artifact_type),
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="truncate text-[14px] leading-5 font-medium text-heading group-hover:text-brand">
                {current?.title ?? part.title}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                v{part.version}
              </span>
            </div>
            {summary && (
              <p className="mt-0.5 line-clamp-1 text-[13px] leading-[18px] text-muted-foreground">
                {summary}
              </p>
            )}
          </div>
          <ChevronRight
            size={15}
            className="mt-0.5 shrink-0 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5"
          />
        </Link>
      </div>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="flex w-auto items-center gap-1 px-3.5 pb-2 text-[11px] font-medium text-muted-foreground hover:text-heading">
          <span>预览</span>
          <ChevronDown size={12} className={cn("transition-transform", open && "rotate-180")} />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {open &&
            (detail.isPending ? (
              <div className="flex items-center gap-2 px-3.5 py-2 text-xs text-muted-foreground">
                <Spinner className="size-3.5" /> 加载中…
              </div>
            ) : (
              <ArtifactPartPreview rev={detail.data} title={current?.title ?? part.title} />
            ))}
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};

const BriefingPart = ({ part }: { part: Extract<MessagePart, { type: "briefing" }> }) => {
  const navigate = useNavigate();
  const openPrompt = (prompt: string) => {
    emitChatDraft(prompt);
    if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) {
      navigate("/chat?draft=1");
    }
  };
  return (
    <div className="py-0.5">
      <div className="mb-2 flex items-baseline gap-2">
        <span className="text-[14px] font-medium text-heading">
          {part.period === "evening" ? "晚间简报" : "早间简报"}
        </span>
        <span className="text-[11px] text-muted-foreground tabular-nums">{part.date}</span>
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
            {part.pending_reminders.map((item) => (
              <button
                key={item.title}
                type="button"
                onClick={() => openPrompt(item.suggested_prompt)}
                className="inline-flex h-[30px] items-center rounded-full border border-border-strong bg-secondary px-3 text-xs text-foreground transition-colors hover:bg-brand-soft hover:text-info"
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

const QuestionPart = ({ part }: { part: Extract<MessagePart, { type: "question" }> }) => {
  const [replyText, setReplyText] = useState("");
  const [answered, setAnswered] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const taskId = part.task_id ?? null;

  const replyMutation = useMutation({
    mutationFn: (text: string) =>
      api.replyTask(taskId!, {
        text,
        strategy: "steer",
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (_result, text) => {
      setAnswered(text);
      setReplyText("");
      toast("已回复任务", "success");
      void queryClient.invalidateQueries({ queryKey: ["task", taskId] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["chat"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "发送失败", "error"),
  });

  const submitReply = (value: string) => {
    const trimmed = value.trim();
    if (!taskId || !trimmed || replyMutation.isPending) return;
    replyMutation.mutate(trimmed);
  };

  return (
    <div className="py-0.5">
      <div className="flex items-start gap-2">
        <CircleHelp size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
        <p className="text-[14px] leading-5 text-foreground">{part.text}</p>
      </div>
      {part.options && part.options.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5 pl-6">
          {part.options.map((option) =>
            taskId ? (
              <button
                key={option}
                type="button"
                disabled={replyMutation.isPending || answered !== null}
                onClick={() => submitReply(option)}
                className={cn(
                  "inline-flex h-[30px] items-center rounded-full border border-border-strong px-3 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60",
                  answered === option
                    ? "border-primary bg-primary text-primary-foreground"
                    : "bg-secondary text-foreground hover:bg-brand-soft hover:text-info",
                )}
              >
                {option}
              </button>
            ) : (
              <span
                key={option}
                className="inline-flex h-[30px] items-center rounded-full border border-border-strong px-3 text-xs text-muted-foreground"
              >
                {option}
              </span>
            ),
          )}
        </div>
      )}
      {taskId && answered === null && (
        <form
          className="mt-2.5 flex items-center gap-1.5 pl-6"
          onSubmit={(event) => {
            event.preventDefault();
            submitReply(replyText);
          }}
        >
          <Input
            value={replyText}
            disabled={replyMutation.isPending}
            placeholder="回复该任务"
            className="h-8 bg-muted text-[13px]"
            onChange={(event) => setReplyText(event.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            size="icon-sm"
            aria-label="回复任务"
            disabled={!replyText.trim() || replyMutation.isPending}
          >
            {replyMutation.isPending ? <Spinner className="size-3.5" /> : <ArrowUp size={14} />}
          </Button>
        </form>
      )}
      {taskId && answered !== null && (
        <div className="mt-2 flex items-center gap-1.5 pl-6 text-[11px] text-success">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
          <span>已回复</span>
        </div>
      )}
    </div>
  );
};

const formatApprovalPreview = (payload?: Record<string, unknown>): string | null => {
  if (!payload || Object.keys(payload).length === 0) return null;
  if (typeof payload.command === "string") return payload.command;
  if (typeof payload.path === "string") {
    return typeof payload.content === "string"
      ? `${payload.path}\n${payload.content.slice(0, 240)}`
      : payload.path;
  }
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
};

export const ApprovalPart = ({
  part,
}: {
  part: Extract<MessagePart, { type: "approval_request" }>;
}) => {
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(part.editable_fields.map((field) => [field.key, field.value])),
  );
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const resolved = part.status !== "pending";
  const preview = formatApprovalPreview(part.payload);

  const mutation = useMutation({
    mutationFn: (decision: "approve" | "reject") =>
      api.resolveApproval(part.approval_id, {
        decision,
        ...(decision === "approve" && part.editable_fields.length > 0
          ? { edited_params: fields }
          : {}),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (_result, decision) => {
      toast(decision === "approve" ? "已允许" : "已拒绝", "success");
      void queryClient.invalidateQueries({ queryKey: ["chat"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["approvals"] });
      void queryClient.invalidateQueries({ queryKey: ["approval", part.approval_id] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "提交失败", "error"),
  });

  return (
    <div className="py-0.5">
      <div className="mb-2.5 flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn("size-2 shrink-0 rounded-full", riskDotClass(part.risk_level))}
        />
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-heading">
          {part.action_summary || part.tool_name}
        </span>
        <StatusPill status={part.status} className="shrink-0" />
      </div>

      <div className="space-y-2.5">
        <div className="overflow-x-auto rounded-xl bg-muted px-3.5 py-2.5">
          <div className="font-mono text-[11px] text-muted-foreground">{part.tool_name}</div>
          {preview && (
            <pre className="mt-1 font-mono text-[13px] leading-5 whitespace-pre-wrap text-heading">
              {preview}
            </pre>
          )}
        </div>

        {!resolved &&
          part.editable_fields.map((field) => (
            <div key={field.key}>
              <Label className="mb-1" htmlFor={`approval-field-${part.approval_id}-${field.key}`}>
                {field.label}
              </Label>
              {field.type === "textarea" ? (
                <Textarea
                  id={`approval-field-${part.approval_id}-${field.key}`}
                  className="min-h-20 bg-muted font-mono text-[13px]"
                  value={fields[field.key] ?? ""}
                  disabled={mutation.isPending}
                  onChange={(event) =>
                    setFields((current) => ({ ...current, [field.key]: event.target.value }))
                  }
                />
              ) : (
                <Input
                  id={`approval-field-${part.approval_id}-${field.key}`}
                  className="bg-muted font-mono text-[13px]"
                  type={field.type === "datetime" ? "datetime-local" : "text"}
                  value={fields[field.key] ?? ""}
                  disabled={mutation.isPending}
                  onChange={(event) =>
                    setFields((current) => ({ ...current, [field.key]: event.target.value }))
                  }
                />
              )}
            </div>
          ))}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {resolved ? (
            <p className="text-xs text-muted-foreground">
              {part.status === "approved" && "已允许"}
              {part.status === "rejected" && "已拒绝"}
              {part.status === "expired" && "已过期"}
            </p>
          ) : (
            <>
              <Button
                variant="brand"
                size="sm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("approve")}
              >
                {mutation.isPending ? <Spinner /> : <Check size={14} />} 允许
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("reject")}
              >
                <X size={14} /> 拒绝
              </Button>
              <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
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
    case "artifact":
      return <ArtifactPart part={part} />;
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
    case "browser_handoff":
      return <BrowserHandoffView part={part} />;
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
    if (part.type === "artifact") return `交付：${part.title}`;
    if (part.type === "approval_request") return `待确认：${part.action_summary || part.tool_name}`;
    if (part.type === "briefing") {
      return part.highlights[0] ?? (part.period === "evening" ? "晚间简报" : "早间简报");
    }
    if (part.type === "question") return firstLine(part.text, 80);
    if (part.type === "browser_handoff") return `接管浏览器：${part.node_name}`;
  }
  return "（无内容）";
};
