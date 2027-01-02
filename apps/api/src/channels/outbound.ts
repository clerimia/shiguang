import type { Channel, OutboxMessage, WsFrame } from "@shiguang/shared";
import { operatingModeError } from "../durable/recovery-mode";
import type { SqliteExecutor } from "../durable/sqlite";
import { ApiError, notFound } from "../lib/errors";
import type { ResolvedFeishuSecrets } from "../services/runtime-config";
import { getChannelAdapter } from "./registry";
import type { ChannelOutboundResult } from "./types";

export const DEFAULT_OUTBOUND_MAX_ATTEMPTS = 5;
export const DEFAULT_OUTBOUND_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_OUTBOUND_MAX_BACKOFF_MS = 60_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

export type OutboundDeliveryStatus =
  "queued" | "delivered" | "retryable_failed" | "unknown_outcome";

export type OutboundReconcileAction = "confirm_delivered" | "retry" | "skip";

export interface OutboundDeliveryRecord {
  id: string;
  channel: Channel;
  outbox_id: string;
  target_id: string | null;
  delivery_status: OutboundDeliveryStatus;
  attempt_count: number;
  next_retry_at: number | null;
  supports_dedupe: boolean;
  dedupe_key: string | null;
  last_http_status: number | null;
  last_error_code: string | null;
  last_error: string | null;
  external_message_id: string | null;
  reconciled_at: number | null;
  reconcile_note: string | null;
  created_at: number;
  updated_at: number;
}

export interface UpsertOutboundDeliveryInput {
  channel: Channel;
  outboxId: string;
  targetId: string | null;
  deliveryStatus: OutboundDeliveryStatus;
  attemptCount: number;
  nextRetryAt: number | null;
  supportsDedupe: boolean;
  dedupeKey: string | null;
  lastHttpStatus?: number | null;
  lastErrorCode?: string | null;
  lastError?: string | null;
  externalMessageId?: string | null;
  reconciledAt?: number | null;
  reconcileNote?: string | null;
}

/** 组合根注入仓储方法，写入使用当前围栏事务传入的执行器。 */
export interface OutboundStore {
  getLastInboundChannelTarget(
    db: SqliteExecutor,
    channel: Channel,
  ): Promise<{ chat_id: string | null; sender_id: string | null } | null>;
  findOutboxById(db: SqliteExecutor, id: string): Promise<OutboxMessage | null>;
  getOutboundDelivery(
    db: SqliteExecutor,
    channel: Channel,
    outboxId: string,
  ): Promise<OutboundDeliveryRecord | null>;
  listDueOutboundOutbox(
    db: SqliteExecutor,
    channel: Channel,
    now: number,
    limit: number,
  ): Promise<OutboxMessage[]>;
  markOutboxSent(tx: SqliteExecutor, ids: string[]): Promise<void>;
  upsertOutboundDeliveryState(
    tx: SqliteExecutor,
    input: UpsertOutboundDeliveryInput,
    now: number,
  ): Promise<OutboundDeliveryRecord>;
}

export interface OutboundCoordinatorDeps {
  store: OutboundStore;
  db: SqliteExecutor;
  now: () => number;
  feishuSecrets?: ResolvedFeishuSecrets;
  getFeishuSecrets?: () => Promise<ResolvedFeishuSecrets | undefined>;
  dryRun?: boolean;
  publicBaseUrl?: string | null;
  broadcast: (frame: WsFrame) => Promise<boolean>;
  pushOffline: (message: OutboxMessage) => Promise<void>;
  shouldStop?: () => boolean | Promise<boolean>;
  runGuarded?: <T>(
    fn: (tx: SqliteExecutor) => Promise<T>,
  ) => Promise<{ ok: true; value: T } | { ok: false }>;
  defaultSupportsDedupe?: boolean;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface DispatchOutboundOptions {
  supportsDedupe?: boolean;
  dedupeKey?: string;
  forceRetry?: boolean;
}

export const parseRetryAfterMs = (
  header: string | null | undefined,
  now: number,
): number | null => {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.max(0, dateMs - now);
    return Math.min(MAX_RETRY_AFTER_MS, delta);
  }
  return null;
};

export const computeBackoffMs = (
  attemptCount: number,
  baseMs = DEFAULT_OUTBOUND_BASE_BACKOFF_MS,
  maxMs = DEFAULT_OUTBOUND_MAX_BACKOFF_MS,
): number => {
  const safeAttempt = Math.max(1, Math.floor(attemptCount));
  return Math.min(maxMs, baseMs * 2 ** (safeAttempt - 1));
};

export const classifyOutboundFailure = (
  result: Pick<ChannelOutboundResult, "errorKind" | "httpStatus" | "stage" | "error">,
  supportsDedupe: boolean,
): { status: Exclude<OutboundDeliveryStatus, "queued" | "delivered">; errorCode: string } => {
  if (result.errorKind === "rate_limit" || result.httpStatus === 429) {
    return { status: "retryable_failed", errorCode: "RATE_LIMITED" };
  }
  if (result.stage === "auth") {
    if (result.errorKind === "client_error") {
      return { status: "unknown_outcome", errorCode: "CONFIG_OR_AUTH_ERROR" };
    }
    return { status: "retryable_failed", errorCode: "AUTH_TRANSIENT" };
  }
  if (result.errorKind === "network_disconnect" || result.httpStatus === 503) {
    return { status: "retryable_failed", errorCode: "NETWORK_DISCONNECT" };
  }
  if (result.errorKind === "server_error") {
    return { status: "retryable_failed", errorCode: "SERVER_UNAVAILABLE" };
  }
  if (
    result.errorKind === "timeout" ||
    result.errorKind === "lost_receipt" ||
    result.httpStatus === 502 ||
    result.httpStatus === 504
  ) {
    if (supportsDedupe) {
      return {
        status: "retryable_failed",
        errorCode:
          result.errorKind === "timeout" ? "TIMEOUT_WITH_DEDUPE" : "LOST_RECEIPT_WITH_DEDUPE",
      };
    }
    return {
      status: "unknown_outcome",
      errorCode: result.errorKind === "timeout" ? "TIMEOUT_UNKNOWN" : "LOST_RECEIPT_UNKNOWN",
    };
  }
  if (result.errorKind === "client_error") {
    return { status: "unknown_outcome", errorCode: "CLIENT_REJECTED" };
  }
  return supportsDedupe
    ? { status: "retryable_failed", errorCode: "TRANSIENT_WITH_DEDUPE" }
    : { status: "unknown_outcome", errorCode: "UNKNOWN_FAILURE" };
};

/** 与出站消息共用调用方的围栏事务，确保重启后仍有可追踪的排队记录。 */
export const enqueueOutboundDelivery = async (
  store: Pick<OutboundStore, "getOutboundDelivery" | "upsertOutboundDeliveryState">,
  db: SqliteExecutor,
  channel: Channel,
  outboxId: string,
  now: number,
  options?: { supportsDedupe?: boolean; dedupeKey?: string },
): Promise<OutboundDeliveryRecord> => {
  const existing = await store.getOutboundDelivery(db, channel, outboxId);
  if (existing) return existing;
  const supportsDedupe = Boolean(options?.supportsDedupe);
  const dedupeKey = supportsDedupe ? (options?.dedupeKey ?? outboxId).slice(0, 50) : null;
  return store.upsertOutboundDeliveryState(
    db,
    {
      channel,
      outboxId,
      targetId: null,
      deliveryStatus: "queued",
      attemptCount: 0,
      nextRetryAt: now,
      supportsDedupe,
      dedupeKey,
      lastHttpStatus: null,
      lastErrorCode: null,
      lastError: null,
      externalMessageId: null,
    },
    now,
  );
};

const resolveSecretsForChannel = async (
  deps: OutboundCoordinatorDeps,
  channel: Channel,
): Promise<ResolvedFeishuSecrets | undefined> => {
  if (channel !== "feishu") return undefined;
  if (deps.feishuSecrets) return deps.feishuSecrets;
  if (deps.getFeishuSecrets) return deps.getFeishuSecrets();
  return undefined;
};

const isStopped = async (deps: OutboundCoordinatorDeps): Promise<boolean> =>
  Boolean(deps.shouldStop && (await deps.shouldStop()));

const runOutboundDb = async <T>(
  deps: OutboundCoordinatorDeps,
  fn: (tx: SqliteExecutor) => Promise<T>,
): Promise<T> => {
  if (deps.runGuarded) {
    const res = await deps.runGuarded(fn);
    if (!res.ok) throw operatingModeError();
    return res.value;
  }
  if (await isStopped(deps)) throw operatingModeError();
  return fn(deps.db);
};

/** 已投递时幂等返回，结果未知时仅允许主人显式重试。 */
export const dispatchOutboundMessage = async (
  deps: OutboundCoordinatorDeps,
  channel: Channel,
  message: OutboxMessage,
  options?: DispatchOutboundOptions,
): Promise<OutboundDeliveryRecord> => {
  if (await isStopped(deps)) throw operatingModeError();
  const now = deps.now();
  const adapter = getChannelAdapter(channel);

  const delivery = {
    broadcast: deps.broadcast,
    markOutboxSent: async (ids: string[]) => {
      await runOutboundDb(deps, (tx) => deps.store.markOutboxSent(tx, ids));
    },
    pushOffline: deps.pushOffline,
    shouldStop: deps.shouldStop,
    getLastInboundTarget: (ch: Channel) => deps.store.getLastInboundChannelTarget(deps.db, ch),
    // 投递结果统一由本协调器持久化，适配器不重复记录。
    recordOutboundEvent: async () => undefined,
  };
  if (channel === "web") {
    const res = await adapter.deliverOutbound(message, delivery);
    return {
      id: `web:${message.id}`,
      channel: "web",
      outbox_id: message.id,
      target_id: "web",
      delivery_status: res.status === "sent" ? "delivered" : "queued",
      attempt_count: 1,
      next_retry_at: null,
      supports_dedupe: true,
      dedupe_key: message.id,
      last_http_status: null,
      last_error_code: null,
      last_error: res.error ?? null,
      external_message_id: null,
      reconciled_at: null,
      reconcile_note: null,
      created_at: now,
      updated_at: now,
    };
  }

  const existing = await deps.store.getOutboundDelivery(deps.db, channel, message.id);
  if (existing?.delivery_status === "delivered") {
    return existing;
  }
  if (existing?.delivery_status === "unknown_outcome" && !options?.forceRetry) {
    return existing;
  }

  const supportsDedupe =
    options?.supportsDedupe ?? existing?.supports_dedupe ?? deps.defaultSupportsDedupe ?? false;
  const dedupeKey = supportsDedupe
    ? (existing?.dedupe_key ?? options?.dedupeKey ?? message.id).slice(0, 50)
    : null;
  const attemptCount = (existing?.attempt_count ?? 0) + 1;
  const secrets = await resolveSecretsForChannel(deps, channel);
  if (await isStopped(deps)) throw operatingModeError();
  const lastTarget = await deps.store.getLastInboundChannelTarget(deps.db, channel);
  const targetId = lastTarget?.chat_id ?? secrets?.allowedOpenId ?? existing?.target_id ?? null;

  // 发送前在原代际内记录检查点。接收方不支持去重时预记结果未知，防止崩溃后盲目重发。
  await runOutboundDb(deps, (tx) =>
    deps.store.upsertOutboundDeliveryState(
      tx,
      {
        channel,
        outboxId: message.id,
        targetId,
        deliveryStatus: supportsDedupe ? "queued" : "unknown_outcome",
        attemptCount,
        nextRetryAt: null,
        supportsDedupe,
        dedupeKey,
        lastHttpStatus: null,
        lastErrorCode: supportsDedupe ? null : "IN_FLIGHT",
        lastError: null,
        externalMessageId: existing?.external_message_id ?? null,
        reconciledAt: existing?.reconciled_at ?? null,
        reconcileNote: existing?.reconcile_note ?? null,
      },
      now,
    ),
  );

  if (await isStopped(deps)) throw operatingModeError();
  const result = await adapter.deliverOutbound(message, {
    secrets,
    dryRun: deps.dryRun,
    publicBaseUrl: deps.publicBaseUrl,
    dedupeKey,
    ...delivery,
  });

  const finishedAt = deps.now();
  if (result.status === "sent") {
    return runOutboundDb(deps, async (tx) => {
      await deps.store.markOutboxSent(tx, [message.id]);
      return deps.store.upsertOutboundDeliveryState(
        tx,
        {
          channel,
          outboxId: message.id,
          targetId: result.targetId ?? targetId,
          deliveryStatus: "delivered",
          attemptCount,
          nextRetryAt: null,
          supportsDedupe,
          dedupeKey,
          lastHttpStatus: result.httpStatus ?? 200,
          lastErrorCode: null,
          lastError: null,
          externalMessageId: result.externalMessageId ?? null,
          reconciledAt: existing?.reconciled_at ?? null,
          reconcileNote: existing?.reconcile_note ?? null,
        },
        finishedAt,
      );
    });
  }

  if (result.status === "skipped") {
    return (
      (await deps.store.getOutboundDelivery(deps.db, channel, message.id)) ??
      (await runOutboundDb(deps, (tx) =>
        deps.store.upsertOutboundDeliveryState(
          tx,
          {
            channel,
            outboxId: message.id,
            targetId,
            deliveryStatus: "delivered",
            attemptCount,
            nextRetryAt: null,
            supportsDedupe,
            dedupeKey,
            lastHttpStatus: null,
            lastErrorCode: "EMPTY_SKIPPED",
            lastError: null,
            externalMessageId: null,
          },
          finishedAt,
        ),
      ))
    );
  }

  const maxAttempts = deps.maxAttempts ?? DEFAULT_OUTBOUND_MAX_ATTEMPTS;
  const classified = classifyOutboundFailure(result, supportsDedupe);
  if (classified.status === "retryable_failed" && attemptCount < maxAttempts) {
    const retryAfterMs = parseRetryAfterMs(result.retryAfter, finishedAt);
    const delayMs =
      retryAfterMs ??
      computeBackoffMs(
        attemptCount,
        deps.baseBackoffMs ?? DEFAULT_OUTBOUND_BASE_BACKOFF_MS,
        deps.maxBackoffMs ?? DEFAULT_OUTBOUND_MAX_BACKOFF_MS,
      );
    return runOutboundDb(deps, (tx) =>
      deps.store.upsertOutboundDeliveryState(
        tx,
        {
          channel,
          outboxId: message.id,
          targetId: result.targetId ?? targetId,
          deliveryStatus: "retryable_failed",
          attemptCount,
          nextRetryAt: finishedAt + delayMs,
          supportsDedupe,
          dedupeKey,
          lastHttpStatus: result.httpStatus ?? null,
          lastErrorCode: classified.errorCode,
          lastError: result.error ?? "发送失败，等待重试",
          externalMessageId: null,
          reconciledAt: existing?.reconciled_at ?? null,
          reconcileNote: existing?.reconcile_note ?? null,
        },
        finishedAt,
      ),
    );
  }

  return runOutboundDb(deps, (tx) =>
    deps.store.upsertOutboundDeliveryState(
      tx,
      {
        channel,
        outboxId: message.id,
        targetId: result.targetId ?? targetId,
        deliveryStatus: "unknown_outcome",
        attemptCount,
        nextRetryAt: null,
        supportsDedupe,
        dedupeKey,
        lastHttpStatus: result.httpStatus ?? null,
        lastErrorCode:
          classified.status === "retryable_failed" ? "MAX_RETRIES_EXCEEDED" : classified.errorCode,
        lastError: result.error ?? "发送结果不明，等待核对",
        externalMessageId: null,
        reconciledAt: existing?.reconciled_at ?? null,
        reconcileNote: existing?.reconcile_note ?? null,
      },
      finishedAt,
    ),
  );
};

/**
 * Sweeps due `queued` and `retryable_failed` outbound deliveries for an external channel.
 * Never auto-retries `unknown_outcome` or `delivered` rows.
 */
export const dispatchDueOutbound = async (
  deps: OutboundCoordinatorDeps,
  channel: Channel,
  now = deps.now(),
  limit = 20,
): Promise<OutboundDeliveryRecord[]> => {
  if (channel === "web") return [];
  const dueMessages = await deps.store.listDueOutboundOutbox(deps.db, channel, now, limit);
  const results: OutboundDeliveryRecord[] = [];
  for (const message of dueMessages) {
    if (await isStopped(deps)) break;
    try {
      const rec = await dispatchOutboundMessage(deps, channel, message);
      results.push(rec);
    } catch (error) {
      if (error instanceof ApiError && error.code === "RECOVERY_MODE") break;
      throw error;
    }
  }
  return results;
};

/**
 * Owner reconciliation for paused `unknown_outcome` (or `retryable_failed`) deliveries.
 */
export const reconcileOutboundDelivery = async (
  deps: OutboundCoordinatorDeps,
  input: {
    channel: Channel;
    outboxId: string;
    action: OutboundReconcileAction;
    note?: string | null;
    supportsDedupe?: boolean;
  },
): Promise<OutboundDeliveryRecord> => {
  const now = deps.now();
  const message = await deps.store.findOutboxById(deps.db, input.outboxId);
  if (!message) throw notFound("出站消息不存在");
  const existing = await deps.store.getOutboundDelivery(deps.db, input.channel, input.outboxId);

  if (input.action === "confirm_delivered") {
    return runOutboundDb(deps, async (tx) => {
      await deps.store.markOutboxSent(tx, [input.outboxId]);
      return deps.store.upsertOutboundDeliveryState(
        tx,
        {
          channel: input.channel,
          outboxId: input.outboxId,
          targetId: existing?.target_id ?? null,
          deliveryStatus: "delivered",
          attemptCount: existing?.attempt_count ?? 1,
          nextRetryAt: null,
          supportsDedupe: existing?.supports_dedupe ?? false,
          dedupeKey: existing?.dedupe_key ?? null,
          lastHttpStatus: existing?.last_http_status ?? null,
          lastErrorCode: "CONFIRMED_BY_OWNER",
          lastError: null,
          externalMessageId: existing?.external_message_id ?? null,
          reconciledAt: now,
          reconcileNote: input.note ?? null,
        },
        now,
      );
    });
  }

  if (input.action === "skip") {
    return runOutboundDb(deps, (tx) =>
      deps.store.upsertOutboundDeliveryState(
        tx,
        {
          channel: input.channel,
          outboxId: input.outboxId,
          targetId: existing?.target_id ?? null,
          deliveryStatus: "unknown_outcome",
          attemptCount: existing?.attempt_count ?? 0,
          nextRetryAt: null,
          supportsDedupe: existing?.supports_dedupe ?? false,
          dedupeKey: existing?.dedupe_key ?? null,
          lastHttpStatus: existing?.last_http_status ?? null,
          lastErrorCode: "SKIPPED_BY_OWNER",
          lastError: existing?.last_error ?? null,
          externalMessageId: null,
          reconciledAt: now,
          reconcileNote: input.note ?? null,
        },
        now,
      ),
    );
  }

  // action === "retry"
  if (await isStopped(deps)) throw operatingModeError();
  const supportsDedupe = input.supportsDedupe ?? existing?.supports_dedupe ?? false;
  const dedupeKey = supportsDedupe ? (existing?.dedupe_key ?? input.outboxId).slice(0, 50) : null;
  await runOutboundDb(deps, (tx) =>
    deps.store.upsertOutboundDeliveryState(
      tx,
      {
        channel: input.channel,
        outboxId: input.outboxId,
        targetId: existing?.target_id ?? null,
        deliveryStatus: "queued",
        attemptCount: existing?.attempt_count ?? 0,
        nextRetryAt: now,
        supportsDedupe,
        dedupeKey,
        lastHttpStatus: existing?.last_http_status ?? null,
        lastErrorCode: null,
        lastError: null,
        externalMessageId: null,
        reconciledAt: now,
        reconcileNote: input.note ?? null,
      },
      now,
    ),
  );
  return dispatchOutboundMessage(deps, input.channel, message, {
    forceRetry: true,
    supportsDedupe,
    ...(dedupeKey ? { dedupeKey } : {}),
  });
};
