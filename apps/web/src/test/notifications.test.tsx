import { defaultNotificationPreferences, type OutboxMessage } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import {
  currentPushSubscription,
  notificationStatus,
  notifyBriefing,
  notifyMessage,
  requestNotificationPermission,
  subscribePush,
  unsubscribePush,
} from "../lib/notifications";
import { RealtimeProvider } from "../lib/realtime";

const preferences = { ...defaultNotificationPreferences, enabled: true };
const message: OutboxMessage = {
  id: "out",
  target_channel: "task:daily",
  channel: "web",
  parts: [{ type: "text", text: "private" }],
  notified: true,
  lineage: {
    turn_id: "turn",
    trigger_type: "routine_schedule",
    trigger_source: "daily",
    origin_message_id: null,
    source_channel: "web",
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
});

it("stays silent when visible, disabled, or for a silent task or briefing outbox part", async () => {
  await notifyMessage(message, defaultNotificationPreferences);
  await notifyMessage(message, {
    ...preferences,
    categories: { ...preferences.categories, proactive: false },
  });
  await notifyMessage({ ...message, notified: false }, preferences);
  await notifyMessage(
    { ...message, lineage: { ...message.lineage, trigger_type: "dreaming" } },
    preferences,
  );
  await notifyMessage(
    {
      ...message,
      parts: [{ type: "briefing", date: "2026-12-19", highlights: [], pending_reminders: [] }],
    },
    preferences,
  );
  await notifyBriefing({ date: "2026-12-19", period: "morning", notify: false }, preferences);
  await notifyBriefing(
    { date: "2026-12-19", period: "morning", notify: true },
    { ...preferences, categories: { ...preferences.categories, briefing: false } },
  );
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await notifyMessage(message, preferences);
  await notifyBriefing({ date: "2026-12-19", period: "evening", notify: true }, preferences);
  expect(show).not.toHaveBeenCalled();
});

it("routes Outbox, approval and briefing.updated frames through preferences with briefing dedupe", async () => {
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
  const invalidateSpy = vi.spyOn(client, "invalidateQueries");
  const root = createRoot(document.createElement("div"));
  const receive = async (payload: unknown) => {
    await act(async () => {
      socket.onmessage!(new MessageEvent("message", { data: JSON.stringify(payload) }));
    });
  };
  const load = vi.spyOn(api, "pushConfig").mockResolvedValue(config);
  const briefingOutbox: OutboxMessage = {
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
        tool_name: "machine.exec",
        action_summary: "清理临时构建目录",
        risk_level: "high",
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
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RealtimeProvider>
            <div />
          </RealtimeProvider>
        </QueryClientProvider>,
      );
    });
    await receive({ type: "outbox.message", message });
    expect(show).toHaveBeenCalledWith("拾光", { body: "你有一条新提醒", tag: "shiguang-out" });

    // Outbox briefing parts must not trigger notifications.
    await receive({ type: "message.created", message: briefingOutbox });
    expect(show).toHaveBeenCalledTimes(1);

    // Silent briefing.updated invalidates query without notifying.
    await receive({
      type: "briefing.updated",
      date: "2026-12-20",
      period: "morning",
      notify: false,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["briefings"] });
    expect(show).toHaveBeenCalledTimes(1);

    // Scheduled briefing.updated notifies once per date+period tag.
    await receive({
      type: "briefing.updated",
      date: "2026-12-20",
      period: "evening",
      notify: true,
    });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show).toHaveBeenLastCalledWith("拾光", {
      body: "晚间简报已送达",
      tag: "briefing:2026-12-20:evening",
    });

    // Duplicate frame for the same date+period is deduplicated.
    await receive({
      type: "briefing.updated",
      date: "2026-12-20",
      period: "evening",
      notify: true,
    });
    expect(show).toHaveBeenCalledTimes(2);

    // Respects briefing category switch.
    load.mockResolvedValue({ ...config, preferences: onlyApproval });
    await receive({
      type: "briefing.updated",
      date: "2026-12-21",
      period: "morning",
      notify: true,
    });
    expect(show).toHaveBeenCalledTimes(2);

    await receive({ type: "approval.created", message: approval });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(3));
    expect(show).toHaveBeenLastCalledWith(
      "拾光",
      expect.objectContaining({ body: "有一项操作等待你确认" }),
    );
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

it("uses the service worker for briefing deep links and task links when required", async () => {
  show.mockImplementationOnce(() => {
    throw new TypeError("use showNotification");
  });
  const showNotification = vi.fn();
  const serviceWorker = { register: vi.fn(), ready: Promise.resolve({ showNotification }) };
  vi.stubGlobal("navigator", { serviceWorker });
  expect(
    await notifyBriefing({ date: "2026-12-20", period: "evening", notify: true }, preferences),
  ).toBe(true);
  expect(showNotification).toHaveBeenCalledWith(
    "拾光",
    expect.objectContaining({
      tag: "briefing:2026-12-20:evening",
      data: { url: "/briefing?date=2026-12-20&period=evening" },
    }),
  );

  show.mockImplementationOnce(() => {
    throw new TypeError("use showNotification");
  });
  expect(await notifyMessage(message, preferences)).toBe(true);
  expect(showNotification).toHaveBeenLastCalledWith(
    "拾光",
    expect.objectContaining({ data: { url: "/tasks/daily" } }),
  );
});

it("handles denied permission, unsupported browsers and iOS outside the home screen quietly", async () => {
  BrowserNotice.permission = "denied";
  expect(await requestNotificationPermission()).toBe("denied");
  expect(await notifyMessage(message, preferences)).toBe(false);
  expect(await subscribePush(config)).toBe(false);
  BrowserNotice.permission = "default";
  BrowserNotice.requestPermission.mockRejectedValueOnce(new Error("blocked"));
  expect(await requestNotificationPermission()).toBe("denied");
  vi.stubGlobal("Notification", undefined);
  expect(await requestNotificationPermission()).toBe("unsupported");
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  expect(notificationStatus().needsHomeScreen).toBe(true);
});

it("registers on opt-in, syncs device keys and unwinds failed registration", async () => {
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
  expect(await subscribePush(config)).toBe(true);
  expect(post).toHaveBeenCalledWith(input);
  pushManager.getSubscription.mockResolvedValue(device);
  expect(await currentPushSubscription()).toBe(device);
  expect(await unsubscribePush()).toBe(true);
  expect(remove).toHaveBeenCalledWith(input.endpoint);
  pushManager.getSubscription.mockResolvedValue(null);
  post.mockRejectedValueOnce(new Error("offline"));
  expect(await subscribePush(config)).toBe(false);
  expect(device.unsubscribe).toHaveBeenCalledTimes(2);
});
