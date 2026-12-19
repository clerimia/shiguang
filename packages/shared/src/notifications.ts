import type { NotificationPreferences, OutboxMessage } from "./contracts";

type Category = keyof NotificationPreferences["categories"];

export interface NotificationPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
}

export function notificationCategory(message: OutboxMessage): Category | null {
  const { trigger_type, trigger_source } = message.lineage;
  if (
    !message.notified ||
    trigger_source === "corridor" ||
    message.target_channel.startsWith("setup:")
  )
    return null;
  if (message.parts.some((part) => part.type === "briefing")) return "briefing";
  if (trigger_type === "dreaming") return null;
  const approval = message.parts.find((part) => part.type === "approval_request");
  if (approval) return approval.status === "pending" ? "approval" : null;
  if (!message.parts.some((part) => part.type === "text" || part.type === "question")) return null;
  if (
    trigger_type === "routine_schedule" ||
    trigger_type === "follow_up_timer" ||
    trigger_type === "background_task" ||
    trigger_type === "system"
  )
    return "proactive";
  return null;
}

const bodies = {
  approval: "有一项操作等待你确认",
  briefing: "今日简报已送达",
  proactive: "你有一条新提醒",
};

export function notificationFor(
  message: OutboxMessage,
  preferences: NotificationPreferences,
): NotificationPayload | null {
  if (!preferences.enabled) return null;
  const category = notificationCategory(message);
  if (!category || !preferences.categories[category]) return null;
  const taskId = message.target_channel.startsWith("task:")
    ? message.target_channel.slice(5)
    : null;
  return {
    title: "拾光",
    body: bodies[category],
    tag: "shiguang-" + message.id,
    url:
      category === "briefing"
        ? "/briefing"
        : taskId
          ? "/tasks/" + encodeURIComponent(taskId)
          : "/chat",
  };
}
