import type {
  ArtifactRef,
  Channel,
  MessagePart,
  OutboxMessage,
  TaskStatus,
} from "@shiguang/shared";

/**
 * Builds the Web deep-link URL for handling a single original approval.
 * Falls back to a relative same-origin path when no valid http(s) base URL is configured.
 */
export const buildApprovalJumpUrl = (approvalId: string, publicBaseUrl?: string | null): string => {
  const path = `/approvals/${encodeURIComponent(approvalId)}`;
  const raw = publicBaseUrl?.trim();
  if (!raw) return path;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return path;
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}${path}`;
  } catch {
    return path;
  }
};

export interface FormatOutboundOptions {
  publicBaseUrl?: string | null;
}

/**
 * Renders structured Outbox parts into plain text suitable for external IM channels
 * (e.g. Feishu personal DM), including jump links for approvals and terminal task summaries.
 */
export const formatOutboundMessageText = (
  message: OutboxMessage,
  options?: FormatOutboundOptions,
): string =>
  message.parts
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "artifact") {
        return part.summary
          ? `[产出物 v${part.version}] ${part.title}\n${part.summary}`
          : `[产出物 v${part.version}] ${part.title}`;
      }
      if (part.type === "approval_request") {
        const title = part.action_summary || part.tool_name;
        const jumpUrl = buildApprovalJumpUrl(part.approval_id, options?.publicBaseUrl);
        return `[需要审批 · ${part.risk_level}] ${title}\n处理审批：${jumpUrl}`;
      }
      if (part.type === "task_status") {
        return part.summary
          ? `[任务 · ${part.status}] ${part.title}: ${part.summary}`
          : `[任务 · ${part.status}] ${part.title}`;
      }
      if (part.type === "question") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n\n");

export interface TaskTerminalNotificationInput {
  taskId: string;
  runId?: string | null;
  title: string;
  status: TaskStatus;
  summary: string;
  targetChannel: Channel;
  artifactRef?: ArtifactRef;
}

/**
 * Builds isolated terminal-status notification parts routed strictly to the target channel.
 * Does NOT copy messages or history from any other channel.
 */
export const buildTaskTerminalParts = (input: TaskTerminalNotificationInput): MessagePart[] => [
  {
    type: "task_status",
    task_id: input.taskId,
    ...(input.runId ? { run_id: input.runId } : {}),
    title: input.title,
    status: input.status,
    summary: input.summary,
    ...(input.artifactRef ? { artifact_ref: input.artifactRef } : {}),
  },
];

export interface MessagingExtensionDescriptor {
  readonly name: "messaging";
  readonly formatOutboundText: typeof formatOutboundMessageText;
  readonly buildApprovalJumpUrl: typeof buildApprovalJumpUrl;
  readonly buildTaskTerminalParts: typeof buildTaskTerminalParts;
}

/**
 * Messaging Extension seam for future composition in `apps/api/src/agent/extensions/`.
 * Keeps formatting and channel-isolated notification helpers decoupled from `pi-extension.ts`.
 */
export const createMessagingExtension = (): MessagingExtensionDescriptor => ({
  name: "messaging",
  formatOutboundText: formatOutboundMessageText,
  buildApprovalJumpUrl,
  buildTaskTerminalParts,
});
