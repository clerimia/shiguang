import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { App } from "@/app/App";
import { ToastProvider } from "../components/toast";
import { ApiRequestError } from "../lib/api";
import {
  clearPreservedDrafts,
  createInMemoryOfflineStorage,
  createInMemoryShareTargetStorage,
  createMomentStreamStore,
  normalizeLegacyPendingMoment,
  readPreservedDrafts,
  type PendingMoment,
} from "../lib/moment-stream-store";

describe("PWA offline queue compatibility & safety (#23)", () => {
  it("migrates legacy queue records preserving original ID and occurred_at", () => {
    const legacy = {
      id: "legacy-evt-42",
      occurred_at: "2026-11-05T07:30:00.000Z",
      content: "旧版离线记录",
      tags: ["随笔"],
      pinned: true,
    };

    const migrated = normalizeLegacyPendingMoment(legacy);
    expect(migrated).toEqual({
      client_event_id: "legacy-evt-42",
      happened_at: "2026-11-05T07:30:00.000Z",
      created_at: "2026-11-05T07:30:00.000Z",
      content: "旧版离线记录",
      tags: ["随笔"],
      pinned: true,
      links: [],
    });

    const withEventId = normalizeLegacyPendingMoment({
      event_id: "evt-99",
      occurred_at: "2026-11-06T09:00:00.000Z",
      created_at: "2026-11-06T09:01:00.000Z",
      content: "另一种旧字段",
      links: [{ url: "https://example.com" }],
    });
    expect(withEventId?.client_event_id).toBe("evt-99");
    expect(withEventId?.happened_at).toBe("2026-11-06T09:00:00.000Z");
    expect(withEventId?.created_at).toBe("2026-11-06T09:01:00.000Z");
    expect(withEventId?.pinned).toBe(false);
    expect(withEventId?.tags).toEqual([]);
    expect(withEventId?.links).toEqual([{ url: "https://example.com" }]);
  });

  it("refuses to downgrade records with non-link attachments into text-only offline items", () => {
    expect(() =>
      normalizeLegacyPendingMoment({
        client_event_id: "evt-media",
        occurred_at: "2026-11-05T08:00:00.000Z",
        content: "带图片的一刻",
        attachments: [{ kind: "image", r2_key: "moments/owner/pic.png" }],
      }),
    ).not.toThrow();

    const migrated = normalizeLegacyPendingMoment({
      client_event_id: "evt-media",
      occurred_at: "2026-11-05T08:00:00.000Z",
      content: "带图片的一刻",
      attachments: [{ kind: "image", r2_key: "moments/owner/pic.png" }],
    });
    expect(migrated?.error).toContain("附件");
  });

  it("never resurrects an offline item removed during an in-flight failed flush", async () => {
    const storage = createInMemoryOfflineStorage();
    const store = createMomentStreamStore({
      offlineStorage: storage,
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => true,
    });

    const item: PendingMoment = {
      client_event_id: "evt-race-1",
      happened_at: "2026-12-20T10:00:00.000Z",
      created_at: "2026-12-20T10:00:00.000Z",
      content: "并发删除测试",
      tags: [],
      pinned: false,
      links: [],
    };
    await store.enqueuePending(item);

    let rejectSend!: (reason: unknown) => void;
    let markStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const flushPromise = store.flush(
      () =>
        new Promise((_, reject) => {
          rejectSend = reject;
          markStarted();
        }),
    );

    await sendStarted;

    // User deletes the pending capture while send() is in flight
    await store.removePending("evt-race-1");
    // In-flight request fails with network error
    rejectSend(new TypeError("Failed to fetch"));
    await flushPromise;

    expect(await store.listPending()).toEqual([]);

    // Trying to re-enqueue or flush a tombstoned event must not resurrect it.
    const sendSpy = vi.fn().mockResolvedValue({});
    await store.enqueuePending(item);
    await store.flush(sendSpy);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(await store.listPending()).toEqual([]);
  });

  it("keeps item retryable on transient disconnect/5xx and refuses to auto-replay legacy attachment records", async () => {
    const storage = createInMemoryOfflineStorage();
    const store = createMomentStreamStore({
      offlineStorage: storage,
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => true,
    });

    await store.enqueuePending({
      client_event_id: "evt-offline-1",
      happened_at: "2026-12-21T08:00:00.000Z",
      created_at: "2026-12-21T08:00:00.000Z",
      content: "断网后可重试",
      tags: [],
      pinned: false,
      links: [],
    });

    const first = await store.flush(vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(first).toEqual({ flushed: 0, failed: 1 });
    const afterFail = await store.listPending();
    expect(afterFail).toHaveLength(1);
    expect(afterFail[0]?.client_event_id).toBe("evt-offline-1");
    expect(afterFail[0]?.error).toBeTruthy();

    const retrySend = vi.fn().mockResolvedValue({});
    const second = await store.flush(retrySend);
    expect(second).toEqual({ flushed: 1, failed: 0 });
    expect(retrySend).toHaveBeenCalledTimes(1);
    expect(retrySend.mock.calls[0]?.[0].client_event_id).toBe("evt-offline-1");
    expect(retrySend.mock.calls[0]?.[0].happened_at).toBe("2026-12-21T08:00:00.000Z");
    expect(await store.listPending()).toEqual([]);
  });

  it("does not loop infinitely on 410 deleted tombstone from server during flush", async () => {
    const storage = createInMemoryOfflineStorage();
    const store = createMomentStreamStore({
      offlineStorage: storage,
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => true,
    });

    await store.enqueuePending({
      client_event_id: "evt-gone-410",
      happened_at: "2026-12-22T08:00:00.000Z",
      created_at: "2026-12-22T08:00:00.000Z",
      content: "服务端已删除",
      tags: [],
      pinned: false,
      links: [],
    });

    const goneError = Object.assign(new Error("记录已删除"), {
      status: 410,
      code: "MOMENT_DELETED",
    });
    const result = await store.flush(vi.fn().mockRejectedValue(goneError));
    expect(result).toEqual({ flushed: 0, failed: 0 });
    expect(await store.listPending()).toEqual([]);
  });

  it("coalesces concurrent mount, reconnect, and manual retry flushes into a single send", async () => {
    const storage = createInMemoryOfflineStorage();
    const store = createMomentStreamStore({
      offlineStorage: storage,
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => true,
    });

    await store.enqueuePending({
      client_event_id: "evt-concurrent",
      happened_at: "2026-12-23T08:00:00.000Z",
      created_at: "2026-12-23T08:00:00.000Z",
      content: "并发触发补传",
      tags: [],
      pinned: false,
      links: [],
    });

    const send = vi.fn(
      () => new Promise((resolve) => setTimeout(() => resolve({ id: "mom_1" }), 20)),
    );
    const [a, b, c] = await Promise.all([store.flush(send), store.flush(send), store.flush(send)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ flushed: 1, failed: 0 });
    expect(b).toEqual({ flushed: 1, failed: 0 });
    expect(c).toEqual({ flushed: 1, failed: 0 });
    expect(await store.listPending()).toEqual([]);
  });

  it("never replays legacy blocked_media records as text-only during flush", async () => {
    const storage = createInMemoryOfflineStorage();
    const store = createMomentStreamStore({
      offlineStorage: storage,
      shareTargetStorage: createInMemoryShareTargetStorage(),
      isOnline: () => true,
    });
    const legacy = normalizeLegacyPendingMoment({
      client_event_id: "evt-legacy-photo",
      occurred_at: "2026-11-10T10:00:00.000Z",
      content: "带图旧记录",
      attachments: [{ kind: "image", r2_key: "moments/owner/old.png" }],
      uploads: [{ file: new Blob(["photo"]) }],
    })!;
    await store.enqueuePending(legacy);

    const send = vi.fn().mockResolvedValue({});
    const res = await store.flush(send);
    expect(send).not.toHaveBeenCalled();
    expect(res).toEqual({ flushed: 0, failed: 1 });
    const record = normalizeLegacyPendingMoment((await store.listPending())[0]);
    expect(record).toMatchObject({
      client_event_id: "evt-legacy-photo",
      attachments: [{ kind: "image", r2_key: "moments/owner/old.png" }],
      uploads: [{ file: expect.any(Blob) }],
    });
  });

  it("shows update recovery banner on vite:preloadError and 426 API mismatch while preserving drafts", async () => {
    clearPreservedDrafts();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const container = document.createElement("div");
    const textarea = document.createElement("textarea");
    textarea.placeholder = "记下此刻的想法，支持 #标签…";
    textarea.value = "还没发出去的草稿内容";
    document.body.appendChild(textarea);
    document.body.appendChild(container);
    const root = createRoot(container);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ auth_mode: "passcode", configured: true, has_session_cookie: false }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={["/login"]}>
              <ToastProvider>
                <App />
              </ToastProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      // Trigger stale lazy chunk preload error
      const preloadEvent = new Event("vite:preloadError", { cancelable: true });
      await act(async () => {
        window.dispatchEvent(preloadEvent);
      });

      expect(preloadEvent.defaultPrevented).toBe(true);
      expect(container.textContent).toContain("发现新版本");
      expect(readPreservedDrafts()?.moment).toBe("还没发出去的草稿内容");

      // Dismiss and trigger 426 incompatible API error via query cache
      const dismissBtn = [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "稍后",
      );
      await act(async () => {
        dismissBtn?.click();
      });

      await act(async () => {
        await queryClient
          .fetchQuery({
            queryKey: ["incompatible-probe"],
            queryFn: () =>
              Promise.reject(new ApiRequestError(426, "CLIENT_UPDATE_REQUIRED", "请更新客户端")),
          })
          .catch(() => {});
      });

      expect(container.textContent).toContain("发现新版本");
      expect(readPreservedDrafts()?.moment).toBe("还没发出去的草稿内容");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      textarea.remove();
      queryClient.clear();
      clearPreservedDrafts();
      fetchMock.mockRestore();
    }
  });
});
