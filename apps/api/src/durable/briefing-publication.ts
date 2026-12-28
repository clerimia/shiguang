import type {
  BriefingPeriod,
  BriefingUpdatedEvent,
  DailyBriefing,
  WsFrame,
} from "@shiguang/shared";
import { upsertBriefingIfChanged, type BriefingContent } from "./repos/daily";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

export type BriefingPublicationSource = "scheduled" | "manual";

export interface PublishBriefingInput {
  db: SqliteDatabase;
  date: string;
  period: BriefingPeriod;
  content: BriefingContent;
  source: BriefingPublicationSource;
  now: number;
  emitWss?: (frame: BriefingUpdatedFrame) => Promise<unknown> | unknown;
  sendNotify?: (event: BriefingUpdatedEvent) => Promise<unknown> | unknown;
}

export interface PublishBriefingResult {
  briefing: DailyBriefing;
  changed: boolean;
  notify: boolean;
}

const markerKey = (date: string, period: BriefingPeriod) => `briefing:${date}:${period}`;

export type BriefingUpdatedFrame = Extract<WsFrame, { type: "briefing.updated" }>;

const claimReminderMarker = async (
  db: SqliteExecutor,
  key: string,
  now: number,
): Promise<boolean> => {
  return (
    (await db.runCounted(
      `INSERT OR IGNORE INTO app_config (key, value_json, encrypted, updated_at)
       VALUES (?, ?, 0, ?)`,
      key,
      JSON.stringify({ notified: true }),
      now,
    )) > 0
  );
};

export async function publishBriefing({
  db,
  date,
  period,
  content,
  source,
  now,
  emitWss,
  sendNotify,
}: PublishBriefingInput): Promise<PublishBriefingResult> {
  const result = await db.transaction(async (tx) => {
    const { briefing, changed } = await upsertBriefingIfChanged(
      tx,
      { date, period, ...content },
      now,
    );
    const newlyPublished =
      source === "scheduled" && changed
        ? await claimReminderMarker(tx, markerKey(date, period), now)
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
  // The database transaction is the publication boundary. Delivery is a
  // best-effort follow-up so a disconnected WSS client or a failed offline
  // push can never make a committed briefing look like a failed publication.
  try {
    await emitWss?.(event);
  } catch {
    // The next WSS reconnect invalidates and reloads the briefing query.
  }
  if (result.notify) {
    try {
      await sendNotify?.(event);
    } catch {
      // Offline delivery is advisory and must not roll back the publication.
    }
  }
  return result;
}
