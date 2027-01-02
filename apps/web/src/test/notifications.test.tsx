import { notificationsApi } from "@/features/notifications";
import { defaultNotificationPreferences, type OutboxMessage } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  currentPushSubscription,
  notificationStatus,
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

it("stays silent when visible, disabled, or for a silent task", async () => {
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
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await notifyMessage(message, preferences);
  expect(show).not.toHaveBeenCalled();
});

async function mountRealtime() {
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
  const send = async (frame: unknown) => {
    await act(async () => {
      socket.onmessage!(new MessageEvent("message", { data: JSON.stringify(frame) }));
    });
  };
  const load = vi.spyOn(notificationsApi, "pushConfig").mockResolvedValue(config);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <RealtimeProvider>
          <div />
        </RealtimeProvider>
      </QueryClientProvider>,
    );
  });
  return {
    client,
    load,
    send,
    socket: () => socket,
    dispose: async () => {
      await act(async () => root.unmount());
      client.clear();
    },
  };
}

const updated = {
  type: "briefing.updated",
  date: "2026-12-19",
  period: "evening",
  notify: true,
};

it("invalidates on every briefing update, including silent frames, without touching chat or tasks", async () => {
  const { client, load, send, dispose } = await mountRealtime();
  const chat = { messages: [], user_messages: [] };
  client.setQueryData(["chat"], chat);
  client.setQueryData(["tasks"], []);
  try {
    const update = async (notify: boolean) => {
      client.setQueryData(["briefings"], { items: [] });
      await send({ ...updated, notify });
      expect(client.getQueryState(["briefings"])?.isInvalidated).toBe(true);
    };
    await update(false);
    BrowserNotice.permission = "denied";
    await update(true);
    BrowserNotice.permission = "granted";
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await update(true);
    expect(load).not.toHaveBeenCalled();
    visibility.mockReturnValue("hidden");
    load.mockResolvedValueOnce({ ...config, preferences: defaultNotificationPreferences });
    await update(true);
    load.mockResolvedValueOnce({
      ...config,
      preferences: {
        enabled: true,
        categories: { briefing: false, proactive: true, approval: true },
      },
    });
    await update(true);
    load.mockRejectedValueOnce(new Error("offline"));
    await update(true);
    expect(show).not.toHaveBeenCalled();
    load.mockResolvedValueOnce({
      ...config,
      vapid_configured: false,
      preferences: {
        enabled: true,
        categories: { briefing: true, proactive: false, approval: false },
      },
    });
    await update(true);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(
      "拾光",
      expect.objectContaining({
        body: "晚间简报已送达",
        tag: "shiguang-briefing-2026-12-19-evening",
      }),
    );
    expect(client.getQueryData(["chat"])).toBe(chat);
    expect(client.getQueryState(["chat"])?.isInvalidated).toBe(false);
    expect(client.getQueryState(["tasks"])?.isInvalidated).toBe(false);
  } finally {
    await dispose();
  }
});

it("uses the same dated briefing link and tag for persistent notifications", async () => {
  const { send, dispose } = await mountRealtime();
  const showNotification = vi.fn();
  vi.stubGlobal("navigator", {
    serviceWorker: { register: vi.fn(), ready: Promise.resolve({ showNotification }) },
  });
  show.mockImplementationOnce(() => {
    throw new TypeError("persistent only");
  });
  try {
    await send({ ...updated, period: "morning" });
    expect(showNotification).toHaveBeenCalledWith("拾光", {
      body: "今日简报已送达",
      tag: "shiguang-briefing-2026-12-19-morning",
      data: { url: "/briefing?date=2026-12-19&period=morning" },
    });
  } finally {
    await dispose();
  }
});

it("marks briefings stale after reconnect without replaying notices", async () => {
  vi.useFakeTimers();
  const { client, socket, dispose } = await mountRealtime();
  try {
    client.setQueryData(["briefings"], { items: [] });
    await act(async () => {
      socket().onopen!(new Event("open"));
      socket().onclose!(new CloseEvent("close", { code: 1006 }));
      vi.advanceTimersByTime(1000);
      socket().onopen!(new Event("open"));
    });
    expect(client.getQueryState(["briefings"])?.isInvalidated).toBe(true);
    expect(show).not.toHaveBeenCalled();
  } finally {
    await dispose();
    vi.useRealTimers();
  }
});

it("routes Outbox and approval frames through current preferences", async () => {
  const { send, load, dispose } = await mountRealtime();
  const receive = (type: string, message: OutboxMessage) => send({ type, message });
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
  } finally {
    await dispose();
  }
});

it("uses the service worker for task links when the browser requires persistent notices", async () => {
  show.mockImplementationOnce(() => {
    throw new TypeError("use showNotification");
  });
  const showNotification = vi.fn();
  const serviceWorker = { register: vi.fn(), ready: Promise.resolve({ showNotification }) };
  vi.stubGlobal("navigator", { serviceWorker });
  expect(await notifyMessage(message, preferences)).toBe(true);
  expect(showNotification).toHaveBeenCalledWith(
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
  const post = vi
    .spyOn(notificationsApi, "subscribePush")
    .mockResolvedValue({ subscription_count: 1 });
  const remove = vi
    .spyOn(notificationsApi, "unsubscribePush")
    .mockResolvedValue({ subscription_count: 0 });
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
