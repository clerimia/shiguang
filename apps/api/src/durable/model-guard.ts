import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelProbeResponse } from "@shiguang/shared";
import { emptyUsage, messageText, ModelError } from "../agent/pi-providers";
import { localDayRange } from "../lib/time";
import { accrueUsage, recordRunTrace, tokensInRange } from "./repos/tasks";
import { deleteSetting, getSetting, getSettingNumber, setSetting } from "./repos/settings";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

const STATE = "model_outage_state";
const INTERVAL = 5 * 60_000;
const WINDOW = 6 * 60 * 60_000;

interface Outage {
  failures: number;
  since?: number;
  nextProbe?: number;
  retryAfter?: number;
}

const readState = async (db: SqliteExecutor): Promise<Outage> => {
  const raw = await getSetting(db, STATE);
  if (!raw) return { failures: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<Outage>;
    return {
      failures:
        typeof parsed.failures === "number" && Number.isFinite(parsed.failures)
          ? Math.max(0, Math.floor(parsed.failures))
          : 0,
      ...(typeof parsed.since === "number" ? { since: parsed.since } : {}),
      ...(typeof parsed.nextProbe === "number" ? { nextProbe: parsed.nextProbe } : {}),
      ...(typeof parsed.retryAfter === "number" ? { retryAfter: parsed.retryAfter } : {}),
    };
  } catch {
    return { failures: 0 };
  }
};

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

export class ModelGuard {
  constructor(
    private db: SqliteDatabase,
    private host: GuardHost,
  ) {}

  async isHeld() {
    return (await readState(this.db)).since !== undefined;
  }

  async nextProbe() {
    return (await readState(this.db)).nextProbe;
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
      if ((await readState(tx)).since !== undefined) return "hold";
      return this.exhaustedDay(tx, now);
    });
    if (blocked === "hold") throw new ModelError("hold");
    if (blocked !== undefined) {
      if (mainChat) {
        await this.host.notify(`daily:${blocked}`, "今天的用量已到上限，我们明天再聊。");
      }
      throw new ModelError("daily_limit");
    }
  }

  async observe(
    message: Pick<AssistantMessage, "stopReason" | "errorMessage" | "usage">,
    run: GuardGeneration | string,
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
        if (state.failures) await deleteSetting(tx, STATE);
        return;
      }
      if (error === "rate limit" || error === "context_length_exceeded") return;
      state.failures++;
      if (error === "billing" || state.failures >= 3) {
        state.since = now;
        state.nextProbe = now + INTERVAL;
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
      );
      return;
    }
    await this.observe(reply, source);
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
      const deadline = state.since + WINDOW;
      if (mode === "manual") {
        if (now < deadline) return "automatic";
      } else {
        if (state.nextProbe === undefined || state.nextProbe > now) return "cooldown";
        if (now > deadline) {
          delete state.nextProbe;
          await setSetting(tx, STATE, JSON.stringify(state), now);
          return "cooldown";
        }
      }
      if (state.retryAfter !== undefined && now < state.retryAfter) return "cooldown";
      state.nextProbe = mode === "alarm" && now + INTERVAL <= deadline ? now + INTERVAL : undefined;
      const exhausted = (await this.exhaustedDay(tx, now)) !== undefined;
      if (!exhausted) state.retryAfter = now + INTERVAL;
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
