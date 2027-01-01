import { z } from "zod";
import type { OutboxMessage, TaskStatusPart } from "./chat";
import { isoTimestampSchema, type BriefingPeriod } from "./primitives";

/* ------------------------------------------------------------------ */
/* Notifications & Web Push                                            */
/* ------------------------------------------------------------------ */

export const notificationPreferencesSchema = z.object({
  enabled: z.boolean(),
  categories: z.object({
    approval: z.boolean(),
    briefing: z.boolean(),
    proactive: z.boolean(),
  }),
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;
export const defaultNotificationPreferences: NotificationPreferences = {
  enabled: false,
  categories: { approval: true, briefing: true, proactive: true },
};

export const pushUnsubscribeSchema = z.object({
  endpoint: z
    .url({ protocol: /^https$/ })
    .max(4096)
    .pipe(
      z.string().refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && !url.hash;
      }),
    ),
});
export const pushSubscribeSchema = pushUnsubscribeSchema.extend({
  keys: z.object({
    p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
});
export type PushSubscribeRequest = z.infer<typeof pushSubscribeSchema>;

export const pushSubscriptionSchema = pushSubscribeSchema.extend({
  user_agent: z.string().max(512),
  created_at: isoTimestampSchema,
});
export type PushSubscriptionRecord = z.infer<typeof pushSubscriptionSchema>;

export const pushConfigSchema = z.object({
  vapid_configured: z.boolean(),
  vapid_public_key: z.string().nullable(),
  preferences: notificationPreferencesSchema,
  subscription_count: z.number().int().min(0).max(10),
});
export type PushConfig = z.infer<typeof pushConfigSchema>;

type Category = keyof NotificationPreferences["categories"];

export interface NotificationPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
}

export interface BriefingUpdatedEvent {
  date: string;
  period: BriefingPeriod;
  notify: boolean;
}

export function notificationCategory(message: OutboxMessage): Category | null {
  const { trigger_type, trigger_source } = message.lineage;
  if (
    !message.notified ||
    trigger_source === "stream" ||
    message.target_channel.startsWith("setup:")
  )
    return null;
  if (message.parts.some((part) => part.type === "briefing")) return "briefing";
  if (trigger_type === "dreaming") return null;
  const approval = message.parts.find((part) => part.type === "approval_request");
  if (approval) return approval.status === "pending" ? "approval" : null;
  if (
    !message.parts.some(
      (part) =>
        part.type === "text" ||
        part.type === "question" ||
        part.type === "artifact" ||
        (part.type === "task_status" && part.artifact_ref !== undefined),
    )
  )
    return null;
  if (
    trigger_type === "routine_schedule" ||
    trigger_type === "follow_up_timer" ||
    trigger_type === "background_task" ||
    trigger_type === "system"
  )
    return "proactive";
  return null;
}

const bodies: Record<Category, string> = {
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
  const briefing = message.parts.find((part) => part.type === "briefing");
  const isEveningBriefing = category === "briefing" && briefing?.period === "evening";
  const artifact =
    message.parts.find((part) => part.type === "artifact") ??
    message.parts.find(
      (part): part is TaskStatusPart =>
        part.type === "task_status" && part.artifact_ref !== undefined,
    )?.artifact_ref;
  const taskId = message.target_channel.startsWith("task:")
    ? message.target_channel.slice(5)
    : null;
  return {
    title: "拾光",
    body: isEveningBriefing ? "晚间简报已送达" : bodies[category],
    tag: "shiguang-" + message.id,
    url:
      category === "briefing"
        ? isEveningBriefing
          ? "/briefing?period=evening"
          : "/briefing"
        : artifact
          ? `/artifacts/${encodeURIComponent(artifact.artifact_id)}?v=${artifact.version}`
          : taskId
            ? "/tasks/" + encodeURIComponent(taskId)
            : "/chat",
  };
}

export function notificationForBriefing(
  event: BriefingUpdatedEvent,
  preferences: NotificationPreferences,
): NotificationPayload | null {
  if (!event.notify || !preferences.enabled || !preferences.categories.briefing) return null;
  const period = event.period === "evening" ? "evening" : "morning";
  return {
    title: "拾光",
    body: period === "evening" ? "晚间简报已送达" : "今日简报已送达",
    tag: `shiguang-briefing-${event.date}-${period}`,
    url: `/briefing?date=${encodeURIComponent(event.date)}&period=${period}`,
  };
}
