import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelProbeResponse, ModelUnavailableReason } from "@shiguang/shared";
import {
  emptyUsage,
  inferReasonFromMarker,
  isManualFixReason,
  messageText,
  ModelError,
  readAssistantErrorMeta,
} from "../agent/pi-providers";
import { localDayRange } from "../lib/time";
import { MODEL_OUTAGE_STATE_KEY as STATE } from "../services/runtime-config";
import { accrueUsage, recordRunTrace, tokensInRange } from "./repos/tasks";
import { deleteSetting, getSetting, getSettingNumber, setSetting } from "./repos/settings";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

const INTERVAL = 5 * 60_000;
const MAX_BACKOFF = 30 * 60_000;
const WINDOW = 6 * 60 * 60_000;

interface Outage {
  failures: number;
  since?: number;
  nextProbe?: number;
  retryAfter?: number;
  reason?: ModelUnavailableReason;
}

const VALID_REASONS = new Set<ModelUnavailableReason>([
  "not_configured",
  "auth_failed",
  "invalid_model",
  "insufficient_balance",
  "daily_limit",
  "rate_limited",
  "unavailable",
]);

const readState = async (db: SqliteExecutor): Promise<Outage> => {
  const raw = await getSetting(db, STATE);
  if (!raw) return { failures: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<Outage>;
    const reason =
      typeof parsed.reason === "string" &&
      VALID_REASONS.has(parsed.reason as ModelUnavailableReason)
        ? (parsed.reason as ModelUnavailableReason)
        : undefined;
    return {
      failures:
        typeof parsed.failures === "number" && Number.isFinite(parsed.failures)
          ? Math.max(0, Math.floor(parsed.failures))
          : 0,
      ...(typeof parsed.since === "number" ? { since: parsed.since } : {}),
      ...(typeof parsed.nextProbe === "number" ? { nextProbe: parsed.nextProbe } : {}),
      ...(typeof parsed.retryAfter === "number" ? { retryAfter: parsed.retryAfter } : {}),
      ...(reason ? { reason } : {}),
    };
  } catch {
    return { failures: 0 };
  }
};

export interface ModelGuardStatus {
  held: boolean;
  dailyExhausted: boolean;
  reason?: ModelUnavailableReason;
  retryAfterMs?: number;
  nextProbe?: number;
}

export interface ObserveErrorMeta {
  reason?: ModelUnavailableReason;
  retryAfterSec?: number;
}

interface GuardHost {
  syncBudget?(): Promise<number | null>;
  now(): number;
  timezone: string;
  notify(id: string, text: string): Promise<void>;
  recovered(since: number): Promise<void>;
  complete(system: string, input: string, maxTokens: number): Promise<AssistantMessage>;
}

export type GuardGeneration = {
  id: string;
  sessionId: string;
  source: string;
  request: string;
  provider?: string;
  model?: string;
};

const transientBackoffMs = (failures: number): number => {
  const exponent = Math.max(0, Math.min(failures - 3, 3));
  return Math.min(INTERVAL * 2 ** exponent, MAX_BACKOFF);
};

export class ModelGuard {
  constructor(
    private db: SqliteDatabase,
    private host: GuardHost,
  ) {}

  async isHeld() {
    return (await readState(this.db)).since !== undefined;
  }

  async nextProbe() {
    return this.nextWake();
  }

  async nextWake(now?: number): Promise<number | undefined> {
    const state = await readState(this.db);
    if (state.since === undefined) {
      return now !== undefined && state.retryAfter !== undefined && state.retryAfter > now
        ? state.retryAfter
        : undefined;
    }
    if (state.reason && isManualFixReason(state.reason)) return undefined;
    return state.nextProbe;
  }

  async getStatus(): Promise<ModelGuardStatus> {
    await this.host.syncBudget?.();
    const now = this.host.now();
    return this.db.transaction(async (tx) => {
      const state = await readState(tx);
      const exhausted = await this.exhaustedDay(tx, now);
      const held = state.since !== undefined;
      const dailyExhausted = exhausted !== undefined;
      const retryAfterMs =
        state.retryAfter !== undefined && state.retryAfter > now
          ? state.retryAfter - now
          : undefined;
      const manualFix = Boolean(state.reason && isManualFixReason(state.reason));
      const nextProbe = held && !manualFix ? state.nextProbe : undefined;
      const reason: ModelUnavailableReason | undefined = held
        ? (state.reason ?? "unavailable")
        : dailyExhausted
          ? "daily_limit"
          : retryAfterMs !== undefined
            ? (state.reason ?? "rate_limited")
            : undefined;
      return {
        held,
        dailyExhausted,
        ...(reason !== undefined ? { reason } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(nextProbe !== undefined ? { nextProbe } : {}),
      };
    });
  }

  async clearOutage(): Promise<void> {
    await deleteSetting(this.db, STATE);
  }

  private async exhaustedDay(tx: SqliteExecutor, now: number) {
    const limit = await getSettingNumber(tx, "daily_token_limit", -1);
    if (limit < 0) return;
    const [start, end] = localDayRange(this.host.timezone, now);
    if ((await tokensInRange(tx, start, end)) >= limit) return start;
  }

  async check(mainChat: boolean): Promise<void> {
    await this.host.syncBudget?.();
    const now = this.host.now();
    const blocked = await this.db.transaction(async (tx) => {
      const state = await readState(tx);
      if (state.since !== undefined) {
        const retryAfterSec =
          state.retryAfter !== undefined && state.retryAfter > now
            ? Math.ceil((state.retryAfter - now) / 1000)
            : undefined;
        return { kind: "hold" as const, reason: state.reason, retryAfterSec };
      }
      if (state.retryAfter !== undefined && state.retryAfter > now) {
        return {
          kind: "backoff" as const,
          reason: state.reason ?? ("rate_limited" as const),
          retryAfterSec: Math.ceil((state.retryAfter - now) / 1000),
        };
      }
      const dayStart = await this.exhaustedDay(tx, now);
      if (dayStart !== undefined) return { kind: "daily" as const, dayStart };
      return null;
    });
    if (blocked?.kind === "hold") {
      throw new ModelError("hold", undefined, blocked.reason, blocked.retryAfterSec);
    }
    if (blocked?.kind === "backoff") {
      throw new ModelError("rate limit", undefined, blocked.reason, blocked.retryAfterSec);
    }
    if (blocked?.kind === "daily") {
      if (mainChat) {
        await this.host.notify(`daily:${blocked.dayStart}`, "今天的用量已到上限，我们明天再聊。");
      }
      throw new ModelError("daily_limit", undefined, "daily_limit");
    }
  }

  async observe(
    message: Pick<AssistantMessage, "stopReason" | "errorMessage" | "usage">,
    run: GuardGeneration | string,
    meta?: ObserveErrorMeta,
  ): Promise<void> {
    const now = this.host.now();
    const error =
      message.stopReason === "error" ? (message.errorMessage ?? "invalid response") : undefined;
    if (message.stopReason === "aborted" || error === "daily_limit" || error === "hold") return;

    const held = await this.db.transaction(async (tx) => {
      const inputTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
      const outputTokens = message.usage.output;
      const totalTokens = message.usage.totalTokens || inputTokens + outputTokens;
      const dayStart = localDayRange(this.host.timezone, now)[0];

      if (typeof run === "string") {
        const traceId = await recordRunTrace(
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
        const ok = await accrueUsage(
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

      const state = await readState(tx);
      if (state.since !== undefined) return;
      if (!error) {
        if (state.failures || state.reason || state.retryAfter !== undefined) {
          await deleteSetting(tx, STATE);
        }
        return;
      }
      if (error === "context_length_exceeded") return;

      const reason = meta?.reason ?? inferReasonFromMarker(error) ?? "unavailable";
      const retryUntil =
        meta?.retryAfterSec !== undefined && meta.retryAfterSec >= 0
          ? now + meta.retryAfterSec * 1000
          : undefined;

      if (reason === "rate_limited") {
        if (retryUntil !== undefined) {
          state.reason = "rate_limited";
          state.retryAfter = retryUntil;
          await setSetting(tx, STATE, JSON.stringify(state), now);
        }
        return;
      }

      if (isManualFixReason(reason)) {
        state.failures++;
        state.since = now;
        state.reason = reason;
        delete state.nextProbe;
        delete state.retryAfter;
        await setSetting(tx, STATE, JSON.stringify(state), now);
        return state.since;
      }

      state.failures++;
      state.reason = reason;
      if (retryUntil !== undefined) {
        state.retryAfter = retryUntil;
      }
      if (state.failures >= 3) {
        state.since = now;
        const backoff = transientBackoffMs(state.failures);
        const minWait = retryUntil !== undefined ? Math.max(backoff, retryUntil - now) : backoff;
        state.nextProbe = now + minWait;
      }
      await setSetting(tx, STATE, JSON.stringify(state), now);
      return state.since;
    });
    if (held !== undefined) {
      await this.host.notify(`outage:${held}`, "我暂时连不上模型，稍后会自动尝试恢复。");
    }
  }

  private async complete(source: string, system: string, input: string, maxTokens: number) {
    let reply: AssistantMessage;
    try {
      reply = await this.host.complete(system, input, maxTokens);
    } catch (error) {
      await this.observe(
        {
          stopReason: "error",
          errorMessage: error instanceof ModelError ? error.message : "server error",
          usage: error instanceof ModelError && error.usage ? error.usage : emptyUsage(),
        },
        source,
        error instanceof ModelError
          ? {
              ...(error.reason !== undefined ? { reason: error.reason } : {}),
              ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}),
            }
          : { reason: "unavailable" },
      );
      return;
    }
    await this.observe(reply, source, readAssistantErrorMeta(reply));
    return reply;
  }

  async text(
    source: string,
    system: string,
    input: string,
    maxTokens = 4096,
  ): Promise<string | undefined> {
    try {
      await this.check(false);
    } catch (error) {
      if (error instanceof ModelError) return;
      throw error;
    }
    const message = await this.complete(source, system, input, maxTokens);
    if (message?.stopReason === "stop") return messageText(message).trim() || undefined;
  }

  async probe(mode: "alarm" | "manual" = "alarm"): Promise<ModelProbeResponse["status"]> {
    await this.host.syncBudget?.();
    const now = this.host.now();
    const claim = await this.db.transaction(async (tx) => {
      const state = await readState(tx);
      if (state.since === undefined) return "healthy";
      const manualFix = Boolean(state.reason && isManualFixReason(state.reason));
      if (mode === "alarm" && manualFix) {
        if (state.nextProbe !== undefined) {
          delete state.nextProbe;
          await setSetting(tx, STATE, JSON.stringify(state), now);
        }
        return "cooldown";
      }
      const deadline = state.since + WINDOW;
      if (mode === "manual") {
        if (!manualFix && now < deadline) return "automatic";
      } else {
        if (state.nextProbe === undefined || state.nextProbe > now) return "cooldown";
        if (now > deadline) {
          delete state.nextProbe;
          await setSetting(tx, STATE, JSON.stringify(state), now);
          return "cooldown";
        }
      }
      if (state.retryAfter !== undefined && now < state.retryAfter) return "cooldown";
      const backoff = transientBackoffMs(Math.max(3, state.failures + 1));
      state.nextProbe =
        mode === "alarm" && !manualFix && now + backoff <= deadline ? now + backoff : undefined;
      const exhausted = (await this.exhaustedDay(tx, now)) !== undefined;
      if (!exhausted) state.retryAfter = now + (manualFix ? INTERVAL : backoff);
      await setSetting(tx, STATE, JSON.stringify(state), now);
      return exhausted ? "daily_limit" : state.since;
    });
    if (typeof claim !== "number") return claim;
    const reply = await this.complete("outage_probe", "Reply 1", "1", 1);
    if (!reply || (reply.stopReason !== "stop" && reply.stopReason !== "length")) return "failed";
    await this.host.recovered(claim);
    await deleteSetting(this.db, STATE);
    return "recovered";
  }
}
