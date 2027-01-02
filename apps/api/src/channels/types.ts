import type { Channel, OutboxMessage, UserMessage, WsFrame } from "@shiguang/shared";
import {
  formatOutboundMessageText,
  type FormatOutboundOptions,
} from "../agent/extensions/messaging";

export type OutboundErrorKind =
  | "rate_limit"
  | "network_disconnect"
  | "timeout"
  | "lost_receipt"
  | "server_error"
  | "client_error";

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
  publicBaseUrl?: string | null;
  dedupeKey?: string | null;
  broadcast: (frame: WsFrame) => Promise<boolean>;
  markOutboxSent: (ids: string[]) => Promise<void>;
  pushOffline: (message: OutboxMessage) => Promise<void>;
  shouldStop?: () => boolean | Promise<boolean>;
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
  httpStatus?: number | null;
  providerCode?: number | null;
  retryAfter?: string | null;
  stage?: "auth" | "send";
  errorKind?: OutboundErrorKind;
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

export const extractOutboxPlainText = (
  message: OutboxMessage,
  options?: FormatOutboundOptions,
): string => formatOutboundMessageText(message, options);
