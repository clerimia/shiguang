import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelProbeResponse, RunOutcome } from "@shiguang/shared";
import { emptyUsage, messageText, ModelError, requireModelReady } from "../lib/model-providers";
import {
  MODEL_OUTAGE_KEY as STATE,
  modelFailureFrom,
  needsModelRepair,
  outageStatus,
  readModelOutage as readState,
  type ModelFailure,
  type ModelStatus,
} from "../services/model-availability";
import { localDayRange } from "../lib/time";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

const INTERVAL = 5 * 60_000;
const WINDOW = 6 * 60 * 60_000;
const DAILY_NOTICE = "model_guard_daily_notice";
const OUTAGE_NOTICE_KEY = "model_guard_outage_notice";
const OUTAGE_NOTICE = "我暂时连不上模型，稍后会自动尝试恢复。";

// 日记和简报跨越模型解析、实际调用及记账，三处必须沿用同一次请求的代际。
type AssertActive = (executor: SqliteExecutor) => Promise<void>;

interface GuardModel {
  view: ModelStatus;
  verificationId?: string;
  probe?(): Promise<AssistantMessage>;
  isCurrent?(tx: SqliteExecutor): Promise<boolean>;
  recordModelResult?(): Promise<boolean>;
}

export interface ModelGuardStore {
  getSetting(db: SqliteExecutor, key: string): Promise<string | null>;
  getSettingNumber(db: SqliteExecutor, key: string, fallback?: number): Promise<number>;
  setSetting(
    db: SqliteExecutor,
    key: string,
    value: string | number | boolean,
    now: number,
  ): Promise<void>;
  deleteSetting(db: SqliteExecutor, key: string): Promise<void>;
  accrueUsage(
    db: SqliteExecutor,
    input: {
      runId: string;
      requestId: string;
      sessionId: string;
      source: string;
      provider?: string;
      model?: string;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
    },
    dayStart: number,
    now: number,
  ): Promise<boolean>;
  recordRunTrace(
    db: SqliteExecutor,
    input: {
      id?: string;
      sessionId: string;
      taskId?: string | null;
      runId?: string | null;
      triggerSource: string;
      batchedEventCount: number;
      stepsCount?: number;
      durationMs: number;
      tokensUsed: number;
      outcome: RunOutcome;
      productionKind?: string | null;
    },
    now: number,
  ): Promise<string>;
  tokensInRange(db: SqliteExecutor, from: number, until: number): Promise<number>;
}

interface GuardHost {
  store: ModelGuardStore;
  resolveModel?(): Promise<GuardModel>;
  syncBudget?(): Promise<number | null>;
  now(): number;
  timezone: string;
  notify(id: string, text: string): Promise<void>;
  recovered(since: number): Promise<void>;
  complete(system: string, input: string, maxTokens: number): Promise<AssistantMessage>;
}

interface ObservationResult {
  recorded?: boolean;
  notice?: { id: string; text: string };
}

export type GuardGeneration = {
  id: string;
  sessionId: string;
  source: string;
  request: string;
  provider?: string;
  model?: string;
};

export class ModelGuard {
  constructor(
    private db: SqliteDatabase,
    private host: GuardHost,
  ) {}

  private readOutage(executor: SqliteExecutor, scope?: string) {
    return readState(executor, scope, {
      getSetting: this.host.store.getSetting,
      tokensInRange: this.host.store.tokensInRange,
    });
  }

  async isHeld() {
    const model = await this.host.resolveModel?.();
    if (model && needsModelRepair(model.view)) return false;
    return (await this.readOutage(this.db, model?.verificationId)).since !== undefined;
  }

  async nextProbe() {
    const model = await this.host.resolveModel?.();
    if (model && (needsModelRepair(model.view) || model.view.reason === "daily_limit")) return;
    return (await this.readOutage(this.db, model?.verificationId)).nextProbe;
  }

  private async exhaustedDay(tx: SqliteExecutor, now: number) {
    const limit = await this.host.store.getSettingNumber(tx, "daily_token_limit", -1);
    if (limit < 0) return;
    const [start, end] = localDayRange(this.host.timezone, now);
    if ((await this.host.store.tokensInRange(tx, start, end)) >= limit) return start;
  }

  private async notifyDailyLimit(now: number): Promise<void> {
    const [start] = localDayRange(this.host.timezone, now);
    const shouldNotify = await this.db.transaction(async (tx) => {
      if ((await this.host.store.getSetting(tx, DAILY_NOTICE)) === String(start)) return false;
      await this.host.store.setSetting(tx, DAILY_NOTICE, String(start), now);
      return true;
    });
    if (shouldNotify)
      await this.host.notify(
        `daily:${start}`,
        "今天的用量已到应用内上限（非云账户硬上限），明天自动恢复。",
      );
  }

  async check(mainChat: boolean): Promise<void> {
    await this.host.syncBudget?.();
    const model = await this.host.resolveModel?.();
    if (model) {
      if (mainChat && model.view.reason === "daily_limit")
        await this.notifyDailyLimit(this.host.now());
      return requireModelReady(model.view);
    }
    const now = this.host.now();
    const status = await this.db.transaction(async (tx) => {
      const outage = outageStatus(await this.readOutage(tx), now);
      if (outage) return outage;
      if ((await this.exhaustedDay(tx, now)) !== undefined)
        return { availability: "blocked", reason: "daily_limit" } as const;
    });
    if (mainChat && status?.reason === "daily_limit") await this.notifyDailyLimit(now);
    if (status) {
      // Keep the circuit-breaker contract stable for callers that do not have
      // the newer model-status resolver. The persisted reason is still kept in
      // the state record and is exposed through the host's status path.
      if (status.reason !== "daily_limit")
        throw new ModelError("hold", undefined, status.retry_after);
      requireModelReady(status);
    }
  }

  async observe(
    message: Pick<AssistantMessage, "stopReason" | "errorMessage" | "usage"> &
      Partial<ModelFailure>,
    run: GuardGeneration | string,
    snapshot?: GuardModel,
    assertActive?: AssertActive,
  ): Promise<void> {
    const now = this.host.now();
    const error =
      message.stopReason === "error" ? (message.errorMessage ?? "invalid response") : undefined;
    if (
      message.stopReason === "aborted" ||
      error === "daily_limit" ||
      error === "hold" ||
      error === "not_configured"
    )
      return;
    const model = snapshot ?? (await this.host.resolveModel?.());

    const accepted = await this.db.transaction(
      async (tx): Promise<ObservationResult | undefined> => {
        if (assertActive) await assertActive(tx);
        const inputTokens =
          message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
        const outputTokens = message.usage.output;
        const totalTokens = message.usage.totalTokens || inputTokens + outputTokens;
        const dayStart = localDayRange(this.host.timezone, now)[0];

        if (typeof run === "string") {
          const traceId = await this.host.store.recordRunTrace(
            tx,
            {
              sessionId: "main",
              triggerSource: run,
              batchedEventCount: 0,
              stepsCount: 1,
              durationMs: 0,
              tokensUsed: totalTokens,
              outcome: error ? "failed" : "silent",
            },
            now,
          );
          await tx.run(
            `INSERT OR IGNORE INTO usage_logs
            (id, run_id, request_id, provider, model, input_tokens, output_tokens, total_tokens, created_at)
           VALUES (?, ?, ?, '', '', ?, ?, ?, ?)`,
            `usg_${traceId}`,
            traceId,
            `${run}:${now}`,
            inputTokens,
            outputTokens,
            totalTokens,
            now,
          );
        } else {
          const ok = await this.host.store.accrueUsage(
            tx,
            {
              runId: run.id,
              requestId: run.request,
              sessionId: run.sessionId,
              source: run.source,
              ...(run.provider ? { provider: run.provider } : {}),
              ...(run.model ? { model: run.model } : {}),
              inputTokens,
              outputTokens,
              totalTokens,
            },
            dayStart,
            now,
          );
          if (!ok) return;
        }

        // Usage still belongs to the run, but only its original configuration can
        // receive the observation. Check inside the same transaction as the write.
        if (model?.isCurrent && !(await model.isCurrent(tx))) return;
        const state = await this.readOutage(tx, model?.verificationId);
        if (state.since !== undefined && run !== "outage_probe") return;
        if (!error) {
          if (state.since === undefined && (state.failures || state.retryAfter))
            await this.host.store.deleteSetting(tx, STATE);
          return { recorded: true };
        }
        if (error === "context_length_exceeded") return;
        const failure = modelFailureFrom(message);
        const wasHeld = state.since !== undefined;
        state.reason = failure.reason;
        const retry =
          failure.retry_after === undefined ? undefined : now + failure.retry_after * 1000;
        if (needsModelRepair({ availability: "blocked", ...failure })) {
          state.since = now;
          delete state.nextProbe;
          delete state.retryAfter;
        } else if (failure.reason === "rate_limited") {
          state.retryAfter = retry ?? now + INTERVAL;
          if (state.since !== undefined)
            state.nextProbe = Math.max(now + INTERVAL, state.retryAfter);
        } else {
          state.failures++;
          state.retryAfter = retry;
          if (state.failures >= 3) {
            state.since ??= now;
            state.nextProbe = Math.max(now + INTERVAL, retry ?? 0);
          }
        }
        await this.host.store.setSetting(tx, STATE, JSON.stringify(state), now);
        if (!wasHeld && state.since !== undefined) {
          const id = `outage:${state.since}`;
          if ((await this.host.store.getSetting(tx, OUTAGE_NOTICE_KEY)) !== id) {
            await this.host.store.setSetting(tx, OUTAGE_NOTICE_KEY, id, now);
            return { notice: { id, text: OUTAGE_NOTICE } };
          }
        }
        return;
      },
    );
    if (accepted?.notice) await this.host.notify(accepted.notice.id, accepted.notice.text);
    if (accepted?.recorded && snapshot?.view.availability === "unverified")
      await snapshot.recordModelResult?.();
  }

  private async complete(
    source: string,
    system: string,
    input: string,
    maxTokens: number,
    snapshot?: GuardModel,
    probe?: () => Promise<AssistantMessage>,
    assertActive?: AssertActive,
  ) {
    if (snapshot?.isCurrent && !(await snapshot.isCurrent(this.db))) {
      if (source === "outage_probe") return;
      throw new ModelError("unavailable");
    }
    if (snapshot && source !== "outage_probe") requireModelReady(snapshot.view);
    if (assertActive) await assertActive(this.db);
    let reply: AssistantMessage;
    try {
      reply = probe ? await probe() : await this.host.complete(system, input, maxTokens);
    } catch (error) {
      await this.observe(
        {
          stopReason: "error",
          ...modelFailureFrom(error),
          errorMessage: error instanceof ModelError ? error.message : "server error",
          usage: error instanceof ModelError && error.usage ? error.usage : emptyUsage(),
        },
        source,
        snapshot,
        assertActive,
      );
      if (source !== "outage_probe")
        throw error instanceof ModelError ? error : new ModelError("unavailable");
      return;
    }
    await this.observe(reply, source, snapshot, assertActive);
    return reply;
  }

  async text(
    source: string,
    system: string,
    input: string,
    maxTokens = 4096,
    assertActive?: AssertActive,
  ): Promise<string | undefined> {
    const snapshot = await this.host.resolveModel?.();
    if (!snapshot) await this.check(false);
    const message = await this.complete(
      source,
      system,
      input,
      maxTokens,
      snapshot,
      undefined,
      assertActive,
    );
    if (message?.stopReason === "stop") return messageText(message).trim() || undefined;
    const failure = modelFailureFrom(message);
    throw new ModelError(failure.reason, message?.usage, failure.retry_after);
  }

  async probe(mode: "alarm" | "manual" = "alarm"): Promise<ModelProbeResponse["status"]> {
    await this.host.syncBudget?.();
    const model = await this.host.resolveModel?.();
    if (model && needsModelRepair(model.view)) return "cooldown";
    if (model?.view.reason === "daily_limit") return "daily_limit";
    const now = this.host.now();
    const claim = await this.db.transaction(async (tx) => {
      if (model?.isCurrent && !(await model.isCurrent(tx))) return "cooldown";
      const state = await this.readOutage(tx, model?.verificationId);
      if (state.reason && needsModelRepair({ availability: "blocked", reason: state.reason }))
        return "cooldown";
      if (state.since === undefined) return "healthy";
      const deadline = state.since + WINDOW;
      if (mode === "manual") {
        if (now < deadline) return "automatic";
      } else {
        if (state.nextProbe === undefined || state.nextProbe > now) return "cooldown";
        if (now > deadline) {
          delete state.nextProbe;
          await this.host.store.setSetting(tx, STATE, JSON.stringify(state), now);
          return "cooldown";
        }
      }
      if (state.retryAfter !== undefined && now < state.retryAfter) return "cooldown";
      state.nextProbe = mode === "alarm" && now + INTERVAL <= deadline ? now + INTERVAL : undefined;
      const exhausted = (await this.exhaustedDay(tx, now)) !== undefined;
      if (!exhausted) state.retryAfter = now + INTERVAL;
      await this.host.store.setSetting(tx, STATE, JSON.stringify(state), now);
      return exhausted ? "daily_limit" : state.since;
    });
    if (typeof claim !== "number") return claim;
    const reply = await this.complete("outage_probe", "Reply 1", "1", 1, model, model?.probe);
    if (!reply || (reply.stopReason !== "stop" && reply.stopReason !== "length")) return "failed";
    await this.db.transaction(async (tx) => {
      const state = await this.readOutage(tx, model?.verificationId);
      if (state.since === claim) {
        await this.host.store.deleteSetting(tx, STATE);
        await this.host.store.deleteSetting(tx, OUTAGE_NOTICE_KEY);
      }
    });
    await this.host.recovered(claim);
    return "recovered";
  }
}
