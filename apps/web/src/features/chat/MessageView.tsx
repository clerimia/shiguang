import type { ArtifactRevision, MessagePart, OutboxMessage } from "@shiguang/shared";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, ListChecks, Sparkles } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { BrowserHandoffView } from "@/components/BrowserHandoffView";
import { Markdown } from "@/components/Markdown";
import { Spinner, StatusPill } from "@/components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { artifactPath, artifactVersionQuery } from "@/features/artifacts";
import { DESKTOP_MEDIA_QUERY } from "@/lib/shell-actions";
import { artifactTypeDotClass, cn, firstLine, formatBytes, shortPath } from "@/lib/utils";
import { ApprovalPart } from "./ApprovalPart";
import { dedupeArtifactRefs } from "./chat-timeline";
import { emitChatDraft } from "./handoff";
import { QuestionPart } from "./QuestionPart";

export { ApprovalPart };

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
