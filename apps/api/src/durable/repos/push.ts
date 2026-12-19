import {
  defaultNotificationPreferences,
  notificationPreferencesSchema,
  pushSubscriptionSchema,
  type PushSubscriptionRecord,
} from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";
import { getSetting, setSetting } from "./settings";

export async function getNotificationPreferences(db: SqliteExecutor) {
  const raw = await getSetting(db, "notification_prefs");
  return raw
    ? notificationPreferencesSchema.parse(JSON.parse(raw))
    : defaultNotificationPreferences;
}

export async function getPushSubscriptions(db: SqliteExecutor) {
  const raw = await getSetting(db, "push_subscriptions");
  return raw ? pushSubscriptionSchema.array().parse(JSON.parse(raw)) : [];
}

export async function updateSubscriptions(
  db: SqliteDatabase,
  now: number,
  update: (current: PushSubscriptionRecord[]) => PushSubscriptionRecord[],
) {
  return db.transaction(async (tx) => {
    const subscriptions = update(await getPushSubscriptions(tx)).slice(-10);
    await setSetting(tx, "push_subscriptions", JSON.stringify(subscriptions), now);
    return { subscription_count: subscriptions.length };
  });
}
