import {
  briefingNotificationFor,
  notificationFor,
  pushSubscribeSchema,
  type BriefingPeriod,
  type NotificationPayload,
  type NotificationPreferences,
  type OutboxMessage,
  type PushConfig,
} from "@shiguang/shared";
import { api } from "./api";

export function notificationStatus() {
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const needsHomeScreen =
    ios &&
    !window.matchMedia?.("(display-mode: standalone)").matches &&
    !(navigator as Navigator & { standalone?: boolean }).standalone;
  const permission =
    typeof Notification === "undefined" || needsHomeScreen
      ? ("unsupported" as const)
      : Notification.permission;
  return {
    permission,
    needsHomeScreen,
    pushSupported:
      permission !== "unsupported" && "serviceWorker" in navigator && "PushManager" in window,
  };
}

export async function requestNotificationPermission() {
  const { permission } = notificationStatus();
  if (permission !== "default") return permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return "denied" as const;
  }
}

export function canNotify() {
  return document.visibilityState !== "visible" && notificationStatus().permission === "granted";
}

async function deliverNotification(payload: NotificationPayload): Promise<boolean> {
  const { title, body, tag, url } = payload;
  try {
    const notice = new Notification(title, { body, tag });
    notice.onclick = () => {
      notice.close();
      window.focus();
      window.location.assign(url);
    };
    return true;
  } catch {
    try {
      const registration = await registerNotificationWorker();
      if (!canNotify()) return false;
      await registration.showNotification(title, { body, tag, data: { url } });
      return true;
    } catch {
      return false;
    }
  }
}

export async function notifyMessage(message: OutboxMessage, preferences: NotificationPreferences) {
  if (!canNotify()) return false;
  const payload = notificationFor(message, preferences);
  if (!payload) return false;
  return deliverNotification(payload);
}

export async function notifyBriefing(
  event: { date: string; period: BriefingPeriod; notify: boolean },
  preferences: NotificationPreferences,
) {
  if (!canNotify()) return false;
  const payload = briefingNotificationFor(event, preferences);
  if (!payload) return false;
  return deliverNotification(payload);
}

async function registerNotificationWorker() {
  await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

function applicationServerKey(value: string) {
  const raw = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

export async function currentPushSubscription() {
  if (!notificationStatus().pushSupported) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    return (await registration?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

export async function subscribePush(config: PushConfig) {
  const { pushSupported, permission } = notificationStatus();
  if (
    !pushSupported ||
    permission !== "granted" ||
    !config.vapid_configured ||
    !config.vapid_public_key
  )
    return false;
  let subscription: PushSubscription | null = null;
  let created = false;
  try {
    const { pushManager } = await registerNotificationWorker();
    const key = applicationServerKey(config.vapid_public_key);
    subscription = await pushManager.getSubscription();
    const previous = subscription?.options?.applicationServerKey;
    const previousKey = previous && new Uint8Array(previous);
    if (subscription && previousKey && !key.every((byte, i) => byte === previousKey[i])) {
      await api.unsubscribePush(subscription.endpoint);
      await subscription.unsubscribe();
      subscription = null;
    }
    if (!subscription) {
      subscription = await pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
      created = true;
    }
    const input = pushSubscribeSchema.parse(subscription.toJSON());
    await api.subscribePush(input);
    return true;
  } catch {
    if (created) await subscription?.unsubscribe().catch(() => false);
    return false;
  }
}

export async function unsubscribePush() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration("/");
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return true;
    await api.unsubscribePush(subscription.endpoint);
    return await subscription.unsubscribe();
  } catch {
    return false;
  }
}
