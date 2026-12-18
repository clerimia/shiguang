import type { AssistantMessage } from "@earendil-works/pi-ai";
import { emptyUsage, messageText, ModelError } from "../agent/pi-providers";
import { localDayRange } from "../lib/time";
import { accrueUsage, recordRunTrace, tokensInRange } from "./repos/sessions";
import { deleteSetting, getSetting, getSettingNumber, setSetting } from "./repos/settings";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

const STATE = "model_outage_state";
const INTERVAL = 5 * 60_000;
const WINDOW = 6 * 60 * 60_000;
interface Outage {
  failures: number;
  since?: number;
  nextProbe?: number;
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
    };
  } catch {
    return { failures: 0 };
  }
};

interface GuardHost {
  now(): number;
  timezone: string;
  notify(id: string, text: string): Promise<void>;
  recovered(since: number): Promise<void>;
  complete(system: string, input: string, maxTokens: number): Promise<AssistantMessage>;
}

type Generation = { id: string; sessionId: string; source: string; request: string };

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

  async check(mainChat: boolean, probe = false): Promise<void> {
    const now = this.host.now();
    const blocked = await this.db.transaction(async (tx) => {
      if (!probe && (await readState(tx)).since !== undefined) return "hold";
      const limit = await getSettingNumber(tx, "daily_token_limit", -1);
      if (limit < 0) return;
      const [start, end] = localDayRange(this.host.timezone, now);
      if ((await tokensInRange(tx, start, end)) >= limit) return start;
    });
    if (blocked === "hold") throw new ModelError("hold");
    if (blocked !== undefined) {
      if (mainChat)
        await this.host.notify(`daily:${blocked}`, "今天的用量已到上限，我们明天再聊。");
      throw new ModelError("daily_limit");
    }
  }

  async observe(
    message: Pick<AssistantMessage, "stopReason" | "errorMessage" | "usage">,
    run: Generation | string,
  ): Promise<void> {
    const now = this.host.now();
    const error =
      message.stopReason === "error" ? (message.errorMessage ?? "invalid response") : undefined;
    if (message.stopReason === "aborted" || error === "daily_limit" || error === "hold") return;
    const held = await this.db.transaction(async (tx) => {
      const tokens = message.usage.totalTokens;
      if (typeof run === "string") {
        await recordRunTrace(
          tx,
          {
            sessionId: "main",
            triggerSource: run,
            batchedEventCount: 0,
            stepsCount: 1,
            durationMs: 0,
            tokensUsed: tokens,
            outcome: error ? "failed" : "silent",
          },
          now,
        );
      } else if (
        !(await accrueUsage(tx, run, tokens, localDayRange(this.host.timezone, now)[0], now))
      ) {
        return;
      }
      const state = await readState(tx);
      // Only a scheduled probe may clear a hold. Earlier requests can still be in flight.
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

  // Briefings, diaries and compactions do not go through GenerationTask.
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

  async probe(): Promise<void> {
    const now = this.host.now();
    const since = await this.db.transaction(async (tx) => {
      const state = await readState(tx);
      if (state.since === undefined || state.nextProbe === undefined || state.nextProbe > now)
        return;
      const deadline = state.since + WINDOW;
      // Claim this slot before network I/O so simultaneous alarm deliveries cannot double ping.
      state.nextProbe = now + INTERVAL <= deadline ? now + INTERVAL : undefined;
      await setSetting(tx, STATE, JSON.stringify(state), now);
      if (now <= deadline) return state.since;
    });
    if (since === undefined) return;
    try {
      await this.check(false, true);
    } catch (error) {
      if (error instanceof ModelError) return;
      throw error;
    }
    const reply = await this.complete("outage_probe", "Reply 1", "1", 1);
    if (!reply || (reply.stopReason !== "stop" && reply.stopReason !== "length")) return;
    await this.host.recovered(since);
    await deleteSetting(this.db, STATE);
  }
}
