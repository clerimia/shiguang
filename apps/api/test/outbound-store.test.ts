import type { OutboxMessage } from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import {
  dispatchDueOutbound,
  dispatchOutboundMessage,
  enqueueOutboundDelivery,
  reconcileOutboundDelivery,
  type OutboundCoordinatorDeps,
  type OutboundDeliveryRecord,
  type OutboundStore,
} from "../src/channels/outbound";

const message: OutboxMessage = {
  id: "out-1",
  target_channel: "chat:feishu",
  channel: "feishu",
  parts: [{ type: "text", text: "任务已完成" }],
  lineage: {
    turn_id: "turn_1",
    trigger_type: "background_task",
    trigger_source: "task:t_1",
    origin_message_id: null,
    source_channel: "feishu",
    is_final: true,
  },
  notified: true,
  dispatch_status: "pending",
  created_at: new Date(1_700_000_000_000).toISOString(),
};

const unknown: OutboundDeliveryRecord = {
  id: "delivery-1",
  channel: "feishu",
  outbox_id: message.id,
  target_id: "chat-1",
  delivery_status: "unknown_outcome",
  attempt_count: 1,
  next_retry_at: null,
  supports_dedupe: false,
  dedupe_key: null,
  last_http_status: null,
  last_error_code: "IN_FLIGHT",
  last_error: null,
  external_message_id: null,
  reconciled_at: null,
  reconcile_note: null,
  created_at: 1,
  updated_at: 1,
};

const unexpectedSql = () => {
  throw new Error("出站协调器不能绕过端口访问数据库");
};
const executor = () => ({
  exec: unexpectedSql,
  run: unexpectedSql,
  runCounted: unexpectedSql,
  get: unexpectedSql,
  all: unexpectedSql,
});

const setup = () => {
  const db = executor();
  const tx = executor();
  const store = {
    getLastInboundChannelTarget: vi.fn(async () => ({ chat_id: "chat-1", sender_id: null })),
    findOutboxById: vi.fn(async () => message),
    getOutboundDelivery: vi.fn<OutboundStore["getOutboundDelivery"]>().mockResolvedValue(unknown),
    listDueOutboundOutbox: vi.fn(async () => [message]),
    markOutboxSent: vi.fn<OutboundStore["markOutboxSent"]>().mockResolvedValue(undefined),
    upsertOutboundDeliveryState: vi.fn<OutboundStore["upsertOutboundDeliveryState"]>(
      async (_, input) => ({
        ...unknown,
        delivery_status: input.deliveryStatus,
        attempt_count: input.attemptCount,
      }),
    ),
  } satisfies OutboundStore;
  const deps: OutboundCoordinatorDeps = {
    db,
    store,
    now: () => 10,
    runGuarded: async (fn) => ({ ok: true, value: await fn(tx) }),
    broadcast: async () => false,
    pushOffline: async () => undefined,
    dryRun: true,
    getFeishuSecrets: vi.fn(async () => ({
      enabled: true,
      appId: "test",
      appSecret: "",
      allowedOpenId: "owner",
      verificationToken: undefined,
      encryptKey: undefined,
    })),
  };
  return { deps, store, tx };
};

describe("OutboundStore", () => {
  it("首次入队使用调用方事务，已有检查点时不覆盖", async () => {
    const { store, tx } = setup();
    store.getOutboundDelivery.mockResolvedValueOnce(null);
    await enqueueOutboundDelivery(store, tx, "feishu", message.id, 10);
    expect(store.upsertOutboundDeliveryState).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ deliveryStatus: "queued", attemptCount: 0, nextRetryAt: 10 }),
      10,
    );
    expect(await enqueueOutboundDelivery(store, tx, "feishu", message.id, 11)).toBe(unknown);
    expect(store.upsertOutboundDeliveryState).toHaveBeenCalledTimes(1);
  });

  it("直接投递和过期的扫描结果都不能触发 unknown_outcome 重发", async () => {
    const { deps, store } = setup();
    expect(await dispatchOutboundMessage(deps, "feishu", message)).toBe(unknown);
    expect(await dispatchDueOutbound(deps, "feishu", 10, 3)).toEqual([unknown]);
    expect(store.listDueOutboundOutbox).toHaveBeenCalledWith(deps.db, "feishu", 10, 3);
    expect(store.getOutboundDelivery).toHaveBeenCalledTimes(2);
    expect(deps.getFeishuSecrets).not.toHaveBeenCalled();
    expect(store.getLastInboundChannelTarget).not.toHaveBeenCalled();
    expect(store.upsertOutboundDeliveryState).not.toHaveBeenCalled();
    expect(store.markOutboxSent).not.toHaveBeenCalled();
  });

  it("主人显式重试先排队，再写无去重检查点，最后记录投递成功", async () => {
    const { deps, store, tx } = setup();
    const result = await reconcileOutboundDelivery(deps, {
      channel: "feishu",
      outboxId: message.id,
      action: "retry",
    });
    expect(result.delivery_status).toBe("delivered");
    const writes = store.upsertOutboundDeliveryState.mock.calls;
    expect(
      writes.map(([, input]) => [input.deliveryStatus, input.attemptCount, input.lastErrorCode]),
    ).toEqual([
      ["queued", 1, null],
      ["unknown_outcome", 2, "IN_FLIGHT"],
      ["delivered", 2, null],
    ]);
    for (const [executor] of writes) expect(executor).toBe(tx);
    for (const [executor] of store.markOutboxSent.mock.calls) expect(executor).toBe(tx);
    expect(store.markOutboxSent).toHaveBeenCalledWith(tx, [message.id]);
  });

  it.each(["confirm_delivered", "skip", "retry"] as const)(
    "围栏失效时拒绝 %s 且不写入",
    async (action) => {
      const { deps, store } = setup();
      deps.runGuarded = async () => ({ ok: false });
      await expect(
        reconcileOutboundDelivery(deps, { channel: "feishu", outboxId: message.id, action }),
      ).rejects.toMatchObject({ code: "RECOVERY_MODE" });
      expect(store.markOutboxSent).not.toHaveBeenCalled();
      expect(store.upsertOutboundDeliveryState).not.toHaveBeenCalled();
    },
  );
});
