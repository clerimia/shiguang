import {
  defaultNotificationPreferences,
  notificationPreferencesSchema,
  type PushSubscriptionRecord,
} from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";
import { getSetting, setSetting } from "./settings";

interface PushRow {
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string;
  created_at: number;
  updated_at: number;
}

export async function getNotificationPreferences(db: SqliteExecutor) {
  const raw = await getSetting(db, "notification_prefs");
  if (!raw) return defaultNotificationPreferences;
  try {
    return notificationPreferencesSchema.parse(JSON.parse(raw));
  } catch {
    return defaultNotificationPreferences;
  }
}

export async function getPushSubscriptions(db: SqliteExecutor): Promise<PushSubscriptionRecord[]> {
  const rows = await db.all<PushRow>(
    `SELECT * FROM push_subscriptions ORDER BY updated_at DESC LIMIT 10`,
  );
  return rows.map((row) => ({
    endpoint: row.endpoint,
    keys: { p256dh: row.p256dh, auth: row.auth },
    user_agent: row.user_agent,
    created_at: new Date(row.created_at).toISOString(),
  }));
}

export async function upsertPushSubscription(
  db: SqliteDatabase,
  record: { endpoint: string; keys: { p256dh: string; auth: string }; user_agent: string },
  now: number,
): Promise<{ subscription_count: number }> {
  return db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         updated_at = excluded.updated_at`,
      record.endpoint,
      record.keys.p256dh,
      record.keys.auth,
      record.user_agent.slice(0, 512),
      now,
      now,
    );
    // Keep at most the 10 most recently updated subscriptions.
    await tx.run(
      `DELETE FROM push_subscriptions
        WHERE endpoint NOT IN (
          SELECT endpoint FROM push_subscriptions ORDER BY updated_at DESC LIMIT 10
        )`,
    );
    const row = await tx.get<{ count: number }>(`SELECT COUNT(*) AS count FROM push_subscriptions`);
    return { subscription_count: Number(row?.count ?? 0) };
  });
}

export async function deletePushSubscription(
  db: SqliteDatabase,
  endpoint: string,
): Promise<{ subscription_count: number }> {
  return db.transaction(async (tx) => {
    await tx.run(`DELETE FROM push_subscriptions WHERE endpoint = ?`, endpoint);
    const row = await tx.get<{ count: number }>(`SELECT COUNT(*) AS count FROM push_subscriptions`);
    return { subscription_count: Number(row?.count ?? 0) };
  });
}

export async function setNotificationPreferences(
  db: SqliteExecutor,
  preferences: unknown,
  now: number,
) {
  await setSetting(db, "notification_prefs", JSON.stringify(preferences), now);
}
