import type { OutboxMessage, UserMessage } from "@shiguang/shared";
import type { ChannelAdapter, ChannelOutboundDeps, ChannelOutboundResult } from "./types";

export const webChannelAdapter: ChannelAdapter<undefined> = {
  id: "web",
  root: {
    channel: "web",
    taskId: "main",
    runId: "main",
    title: "主对话",
    outboxChannel: "chat:web",
    defaultTriggerSource: "chat",
  },
  formatUserMessageBroadcast: (message: UserMessage) => ({
    type: "user_message.created",
    message,
  }),
  async deliverOutbound(
    message: OutboxMessage,
    deps: ChannelOutboundDeps<undefined>,
  ): Promise<ChannelOutboundResult> {
    if (deps.shouldStop && (await deps.shouldStop())) return { status: "skipped" };
    if (await deps.broadcast({ type: "outbox.message", message })) {
      if (deps.shouldStop && (await deps.shouldStop())) return { status: "skipped" };
      await deps.markOutboxSent([message.id]);
      return { status: "sent" };
    }
    if (message.notified) {
      if (deps.shouldStop && (await deps.shouldStop())) return { status: "skipped" };
      await deps.pushOffline(message);
    }
    return { status: "skipped" };
  },
};
