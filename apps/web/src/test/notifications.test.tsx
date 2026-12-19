import { defaultNotificationPreferences, type OutboxMessage } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, setCareMemberId } from "../lib/api";
import { RealtimeProvider } from "../lib/realtime";
import {
  currentPushSubscription,
  notificationStatus,
  notifyMessage,
  requestNotificationPermission,
  subscribePush,
  unsubscribePush,
} from "../lib/notifications";

const preferences = { ...defaultNotificationPreferences, enabled: true };
const message: OutboxMessage = {
  id: "out",
  target_channel: "task:daily",
  parts: [{ type: "text", text: "private" }],
  notified: true,
  lineage: {
    turn_id: "turn",
    trigger_type: "routine_schedule",
    trigger_source: "daily",
    origin_message_id: null,
    is_final: true,
  },
  dispatch_status: "pending",
  created_at: new Date().toISOString(),
};
const config = {
  preferences,
  vapid_configured: true,
  vapid_public_key: "BA" + "A".repeat(85),
  subscription_count: 0,
};
const show = vi.fn();
class BrowserNotice {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn();
  constructor(title: string, options: NotificationOptions) {
    show(title, options);
  }
}

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  BrowserNotice.permission = "granted";
  vi.stubGlobal("Notification", BrowserNotice);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  setCareMemberId(null);
});

it("stays silent when visible, in care mode, disabled, or for a silent task", async () => {
  await notifyMessage(message, preferences, "member");
  await notifyMessage(message, defaultNotificationPreferences, null);
  await notifyMessage(
    message,
    { ...preferences, categories: { ...preferences.categories, proactive: false } },
    null,
  );
  await notifyMessage({ ...message, notified: false }, preferences, null);
  await notifyMessage(
    { ...message, lineage: { ...message.lineage, trigger_type: "dreaming" } },
    preferences,
    null,
  );
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await notifyMessage(message, preferences, null);
  expect(show).not.toHaveBeenCalled();
});

it("routes Outbox and created frames through the hidden owner's current preferences", async () => {
  let socket: WebSocket;
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor() {
        socket = this as unknown as WebSocket;
      }
      close() {}
    },
  );
  const client = new QueryClient();
  const root = createRoot(document.createElement("div"));
  const render = async (careMemberId: string | null) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RealtimeProvider viewMemberId={careMemberId ?? "self"} careMemberId={careMemberId}>
            <div />
          </RealtimeProvider>
        </QueryClientProvider>,
      );
    });
  };
  const receive = async (type: string, item: OutboxMessage) => {
    await act(async () => {
      socket.onmessage!(
        new MessageEvent("message", { data: JSON.stringify({ type, message: item }) }),
      );
    });
  };
  const load = vi.spyOn(api, "pushConfig").mockResolvedValue(config);
  const briefing: OutboxMessage = {
    ...message,
    lineage: { ...message.lineage, trigger_type: "dreaming" },
    parts: [{ type: "briefing", date: "2026-12-19", highlights: [], pending_reminders: [] }],
  };
  const approval: OutboxMessage = {
    ...message,
    parts: [
      {
        type: "approval_request",
        approval_id: "item",
        status: "pending",
        tool_name: "send_email",
        workflow_id: null,
        expires_at: "tomorrow",
        editable_fields: [],
      },
    ],
  };
  const onlyApproval = {
    enabled: true,
    categories: { proactive: false, briefing: false, approval: true },
  };
  try {
    await render(null);
    await receive("outbox.message", message);
    expect(show).toHaveBeenCalledWith("拾光", { body: "你有一条新提醒", tag: "shiguang-out" });
    await receive("message.created", briefing);
    expect(show).toHaveBeenLastCalledWith(
      "拾光",
      expect.objectContaining({ body: "今日简报已送达" }),
    );
    load.mockResolvedValue({ ...config, preferences: onlyApproval });
    await receive("message.created", briefing);
    expect(show).toHaveBeenCalledTimes(2);
    await receive("approval.created", approval);
    expect(show).toHaveBeenLastCalledWith(
      "拾光",
      expect.objectContaining({ body: "有一项操作等待你确认" }),
    );
    await render("member");
    await receive("approval.created", approval);
    expect(show).toHaveBeenCalledTimes(3);
    expect(load).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

it("uses the service worker for task links when the browser requires persistent notices", async () => {
  show.mockImplementationOnce(() => {
    throw new TypeError("use showNotification");
  });
  const showNotification = vi.fn();
  const serviceWorker = { register: vi.fn(), ready: Promise.resolve({ showNotification }) };
  vi.stubGlobal("navigator", { serviceWorker });
  expect(await notifyMessage(message, preferences, null)).toBe(true);
  expect(showNotification).toHaveBeenCalledWith(
    "拾光",
    expect.objectContaining({
      data: { url: "/tasks/daily" },
    }),
  );
});

it("handles denied permission, unsupported browsers and iOS outside the home screen quietly", async () => {
  BrowserNotice.permission = "denied";
  expect(await requestNotificationPermission()).toBe("denied");
  expect(await notifyMessage(message, preferences, null)).toBe(false);
  expect(await subscribePush(config)).toBe(false);
  expect(BrowserNotice.requestPermission).not.toHaveBeenCalled();
  BrowserNotice.permission = "default";
  BrowserNotice.requestPermission.mockRejectedValueOnce(new Error("blocked"));
  expect(await requestNotificationPermission()).toBe("denied");
  vi.stubGlobal("Notification", undefined);
  expect(await requestNotificationPermission()).toBe("unsupported");
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  expect(notificationStatus().needsHomeScreen).toBe(true);
  expect(show).not.toHaveBeenCalled();
});

it("registers on opt-in, syncs device keys and unwinds a failed registration", async () => {
  const input = {
    endpoint: "https://push.example.test/1",
    keys: { p256dh: config.vapid_public_key, auth: "A".repeat(22) },
  };
  const device = {
    endpoint: input.endpoint,
    toJSON: () => input,
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValue(null),
    subscribe: vi.fn().mockResolvedValue(device),
  };
  const serviceWorker = {
    register: vi.fn(),
    ready: Promise.resolve({ pushManager }),
    getRegistration: vi.fn().mockResolvedValue({ pushManager }),
  };
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("PushManager", class {});
  const post = vi.spyOn(api, "subscribePush").mockResolvedValue({ subscription_count: 1 });
  const remove = vi.spyOn(api, "unsubscribePush").mockResolvedValue({ subscription_count: 0 });
  expect(await subscribePush({ ...config, vapid_configured: false })).toBe(false);
  expect(serviceWorker.register).not.toHaveBeenCalled();
  expect(await subscribePush(config)).toBe(true);
  expect(serviceWorker.register).toHaveBeenCalledWith("/sw.js");
  expect(pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: Uint8Array.of(4, ...new Uint8Array(64)),
  });
  expect(post).toHaveBeenCalledWith(input);
  pushManager.getSubscription.mockResolvedValue(device);
  expect(await currentPushSubscription()).toBe(device);
  expect(await unsubscribePush()).toBe(true);
  expect(remove).toHaveBeenCalledWith(input.endpoint);
  expect(device.unsubscribe).toHaveBeenCalledTimes(1);
  pushManager.getSubscription.mockResolvedValue(null);
  post.mockRejectedValueOnce(new Error("offline"));
  expect(await subscribePush(config)).toBe(false);
  expect(device.unsubscribe).toHaveBeenCalledTimes(2);
  setCareMemberId("member");
  expect(await subscribePush(config)).toBe(false);
  expect(await unsubscribePush()).toBe(false);
});
