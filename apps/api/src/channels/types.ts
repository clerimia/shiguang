import type { Channel, OutboxMessage, UserMessage, WsFrame } from "@shiguang/shared";

export interface ChannelRootSpec {
  channel: Channel;
  taskId: string;
  runId: string;
  title: string;
  outboxChannel: `chat:${Channel}`;
  defaultTriggerSource: string;
}

export interface ChannelWebhookRequest {
  rawBody: string;
  headers: Record<string, string | undefined>;
}

export interface ChannelInboundMessage {
  channel: Channel;
  externalEventId: string;
  clientEventId: string;
  text: string;
  chatId: string | null;
  senderId: string | null;
  messageId: string | null;
  triggerSource: string;
  rawPayload: unknown;
}

export type ChannelWebhookOutcome =
  | { kind: "challenge"; status: 200; bodyJson: string }
  | { kind: "rejected"; status: 400 | 403; bodyJson: string }
  | { kind: "ignored"; status: 200; bodyJson: string }
  | { kind: "inbound"; message: ChannelInboundMessage };

export interface ChannelOutboundDeps<TSecrets = unknown> {
  secrets?: TSecrets;
  dryRun?: boolean;
  broadcast: (frame: WsFrame) => Promise<boolean>;
  markOutboxSent: (ids: string[]) => Promise<void>;
  pushOffline: (message: OutboxMessage) => Promise<void>;
  getLastInboundTarget: (
    channel: Channel,
  ) => Promise<{ chat_id: string | null; sender_id: string | null } | null>;
  recordOutboundEvent: (input: {
    channel: Channel;
    externalEventId: string;
    chatId: string | null;
    outboxId: string | null;
    status: "sent" | "failed";
    error?: string | null;
    payload?: unknown;
  }) => Promise<void>;
}

export interface ChannelOutboundResult {
  status: "sent" | "failed" | "skipped";
  externalMessageId?: string | null;
  targetId?: string | null;
  error?: string | null;
  dryRun?: boolean;
}

/**
 * Unified Channel adapter contract:
 * - Maps 1:1 to a single continuous `channel_root` Conversation in UserHub DO.
 * - Normalizes inbound webhooks into `sendChat()` inputs without creating a
 *   second conversation, dedupe queue, or approval state.
 * - Dispatches outbox messages back to the channel's transport.
 */
export interface ChannelAdapter<TSecrets = unknown> {
  readonly id: Channel;
  readonly root: ChannelRootSpec;
  parseWebhook?: (
    input: ChannelWebhookRequest,
    secrets: TSecrets,
  ) => Promise<ChannelWebhookOutcome>;
  deliverOutbound: (
    message: OutboxMessage,
    deps: ChannelOutboundDeps<TSecrets>,
  ) => Promise<ChannelOutboundResult>;
  formatUserMessageBroadcast?: (message: UserMessage) => WsFrame | null;
}

export const extractOutboxPlainText = (message: OutboxMessage): string =>
  message.parts
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "artifact") return `[产出物 v${part.version}] ${part.title}`;
      if (part.type === "approval_request") {
        return `[需要审批 · ${part.risk_level}] ${part.action_summary}`;
      }
      if (part.type === "task_status") {
        return `[任务 · ${part.status}] ${part.title}: ${part.summary}`;
      }
      if (part.type === "question") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
