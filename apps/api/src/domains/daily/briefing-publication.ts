import type {
  BriefingPeriod,
  BriefingUpdatedEvent,
  DailyBriefing,
  WsFrame,
} from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "../../durable/sqlite";
import { briefingReminderMarkerKey, type BriefingContent } from "./daily-rules";

export type BriefingPublicationSource = "scheduled" | "manual";

export type BriefingUpdatedFrame = Extract<WsFrame, { type: "briefing.updated" }>;

export interface PublishBriefingRecord extends BriefingContent {
  date: string;
  period: BriefingPeriod;
}

export type UpsertBriefingPort = (
  tx: SqliteExecutor,
  input: PublishBriefingRecord,
  now: number,
) => Promise<{ briefing: DailyBriefing; changed: boolean }>;

export type ClaimReminderMarkerPort = (
  tx: SqliteExecutor,
  key: string,
  now: number,
) => Promise<boolean>;

export interface PublishBriefingInput {
  db: SqliteDatabase;
  date: string;
  period: BriefingPeriod;
  content: BriefingContent;
  source: BriefingPublicationSource;
  now: number;
  upsertBriefing: UpsertBriefingPort;
  claimReminderMarker: ClaimReminderMarkerPort;
  emitWss?: (frame: BriefingUpdatedFrame) => Promise<unknown> | unknown;
  sendNotify?: (event: BriefingUpdatedEvent) => Promise<unknown> | unknown;
}

export interface PublishBriefingResult {
  briefing: DailyBriefing;
  changed: boolean;
  notify: boolean;
}

/**
 * 原子提交简报变更与定时提醒去重标记；WSS 广播与离线推送仅在提交后尽力执行。
 */
export async function publishBriefing({
  db,
  date,
  period,
  content,
  source,
  now,
  upsertBriefing,
  claimReminderMarker,
  emitWss,
  sendNotify,
}: PublishBriefingInput): Promise<PublishBriefingResult> {
  const result = await db.transaction(async (tx) => {
    const { briefing, changed } = await upsertBriefing(tx, { date, period, ...content }, now);
    const newlyPublished =
      source === "scheduled" && changed
        ? await claimReminderMarker(tx, briefingReminderMarkerKey(date, period), now)
        : false;
    return {
      briefing,
      changed,
      notify: source === "scheduled" && changed && newlyPublished,
    };
  });

  if (!result.changed) return result;
  const event: BriefingUpdatedFrame = {
    type: "briefing.updated",
    date,
    period,
    notify: result.notify,
  };
  // 数据库事务是发布边界；WSS 与离线推送失败不能使已提交的简报被视作失败。
  try {
    await emitWss?.(event);
  } catch {
    // 下次 WSS 重连会自动失效并重新加载简报查询。
  }
  if (result.notify) {
    try {
      await sendNotify?.(event);
    } catch {
      // 离线通知为尽责投递，不能回滚已提交简报。
    }
  }
  return result;
}
