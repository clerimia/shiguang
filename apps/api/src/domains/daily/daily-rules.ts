import {
  defaultNotificationPreferences,
  notificationPreferencesSchema,
  type BriefingPeriod,
  type BriefingSection,
  type NotificationPreferences,
} from "@shiguang/shared";

export interface BriefingContent {
  title: string;
  summary: string;
  sections: BriefingSection[];
  highlights: string[];
  pending_reminders: Array<{ title: string; suggested_prompt: string }>;
}

/** 简报内容指纹，用于发布去重与变更判定。 */
export const briefingContentFingerprint = (content: BriefingContent): string =>
  JSON.stringify({
    title: content.title,
    summary: content.summary,
    sections: content.sections,
    highlights: content.highlights,
    pending_reminders: content.pending_reminders,
  });

/** 定时简报通知幂等标记键。 */
export const briefingReminderMarkerKey = (date: string, period: BriefingPeriod): string =>
  `briefing:${date}:${period}`;

/** 早晚简报偏好设置键。 */
export const briefingPreferenceKey = (
  period: BriefingPeriod,
): "briefing_preference" | "evening_briefing_preference" =>
  period === "evening" ? "evening_briefing_preference" : "briefing_preference";

export const NOTIFICATION_PREFS_KEY = "notification_prefs";

/** 解析通知偏好，缺失或损坏时回退默认值。 */
export const parseNotificationPreferences = (raw: string | null): NotificationPreferences => {
  if (!raw) return defaultNotificationPreferences;
  try {
    return notificationPreferencesSchema.parse(JSON.parse(raw));
  } catch {
    return defaultNotificationPreferences;
  }
};

/** 游标只记录最后时间戳上已覆盖的 ID，以兼容非单调 ID 与同毫秒并发写入。 */
export type DreamingCursor = { at: number; ids: string[] };
export type DreamingProgress = { moments: DreamingCursor; tasks: DreamingCursor };

export const DREAMING_PROGRESS_KEY = "dreaming_progress";

export const emptyDreamingProgress = (): DreamingProgress => ({
  moments: { at: 0, ids: [] },
  tasks: { at: 0, ids: [] },
});

export const parseDreamingProgress = (raw: string | null): DreamingProgress => {
  if (raw === null) return emptyDreamingProgress();
  return JSON.parse(raw) as DreamingProgress;
};

/** 合并两个游标，允许手动与定时 Dreaming 乱序完成。 */
export const mergeDreamingCursor = (
  current: DreamingCursor,
  next: DreamingCursor,
): DreamingCursor => {
  if (current.at !== next.at) return current.at > next.at ? current : next;
  return { at: current.at, ids: [...new Set([...current.ids, ...next.ids])] };
};

export const mergeDreamingProgress = (
  current: DreamingProgress,
  next: DreamingProgress,
): DreamingProgress => ({
  moments: mergeDreamingCursor(current.moments, next.moments),
  tasks: mergeDreamingCursor(current.tasks, next.tasks),
});

export const coveredDreamingCursor = (
  cursor: DreamingCursor,
  rows: Array<{ id: string; at: number }>,
): DreamingCursor => {
  const last = rows.at(-1);
  if (!last) return cursor;
  return mergeDreamingCursor(cursor, {
    at: last.at,
    ids: rows.filter((row) => row.at === last.at).map((row) => row.id),
  });
};
