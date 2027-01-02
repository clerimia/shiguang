import type { NotificationPreferences, PushConfig, PushSubscribeRequest } from "@shiguang/shared";
import { request } from "@/lib/api";
export const notificationsApi = {
  /* Push & Notifications */
  pushConfig: () => request<PushConfig>("/api/push/config"),
  updateNotificationPreferences: (body: NotificationPreferences) =>
    request<{ preferences: NotificationPreferences }>("/api/push/preferences", {
      method: "PUT",
      body,
    }),
  subscribePush: (body: PushSubscribeRequest) =>
    request<{ subscription_count: number }>("/api/push/subscribe", { method: "POST", body }),
  unsubscribePush: (endpoint: string) =>
    request<{ subscription_count: number }>("/api/push/subscribe", {
      method: "DELETE",
      body: { endpoint },
    }),
};
