import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelGuard, type ModelGuardStore } from "../src/durable/model-guard";
import { listRecentOutbox } from "../src/durable/repos/outbox";
import {
  BACKUP_STALE_MS,
  DEFAULT_ALERT_GRACE_MS,
  evaluateAndNotifySystemAlerts,
  MACHINE_OFFLINE_ALERT_GRACE_MS,
  type SystemAlertInput,
} from "../src/durable/system-alerts";
import { MAX_CONCURRENT_TASK_RUNS, TaskScheduler } from "../src/durable/task-scheduler";
import { getHub } from "../src/durable/user-hub";
import { createTaskRow, enqueueTaskRunIdempotent } from "../src/durable/repos/tasks";
import type { Env } from "../src/env";
import {
  deleteSetting,
  getSetting,
  getSettingNumber,
  setSetting,
} from "../src/durable/repos/settings";
import { accrueUsage, recordRunTrace, tokensInRange } from "../src/durable/repos/usage";

const guardStore: ModelGuardStore = {
  getSetting,
  getSettingNumber,
  setSetting,
  deleteSetting,
  accrueUsage,
  recordRunTrace,
  tokensInRange,
};
const alertSettingsPort = { getSetting, setSetting };
import { localDayRange } from "../src/lib/time";

const baseBindings = env as unknown as Env;

beforeEach(async () => {
  await reset();
});

describe("Ticket #48: serious failure alerts, deduplication, recovery reset & budget caps", () => {
  it("silences transient backup/model/machine jitter, deduplicates ongoing faults, and re-arms after recovery", async () => {
    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const t0 = Date.parse("2026-12-29T08:00:00.000Z");
      const sent: Array<{ key: string; correlationId: string; text: string }> = [];
      const notify = async (n: { key: string; correlationId: string; text: string }) => {
        sent.push(n);
      };

      const healthy = (now: number): SystemAlertInput => ({
        now,
        backup: { configured: true, latestVerifiedAtMs: now - 3600_000 },
        model: { availability: "ready" },
        blockedMachines: [
          {
            nodeId: "mach_secret_node_id",
            online: true,
            lastSeenAtMs: now,
            blockingTaskCount: 1,
          },
        ],
      });

      // 1. Healthy baseline emits nothing
      await evaluateAndNotifySystemAlerts(db, healthy(t0), notify, alertSettingsPort);
      expect(sent).toHaveLength(0);

      // 2. Brief stale backup / invalid model / offline machine (< grace) stay silent
      const faulted = (now: number): SystemAlertInput => ({
        now,
        backup: { configured: true, latestVerifiedAtMs: t0 - BACKUP_STALE_MS - 60_000 },
        model: { availability: "blocked", reason: "auth_failed" },
        blockedMachines: [
          {
            nodeId: "mach_secret_node_id",
            online: false,
            lastSeenAtMs: t0,
            blockingTaskCount: 1,
          },
          {
            nodeId: "mach_idle_offline",
            online: false,
            lastSeenAtMs: t0 - 24 * 3600_000,
            blockingTaskCount: 0,
          },
        ],
      });
      await evaluateAndNotifySystemAlerts(db, faulted(t0), notify, alertSettingsPort);
      await evaluateAndNotifySystemAlerts(
        db,
        faulted(t0 + DEFAULT_ALERT_GRACE_MS - 1),
        notify,
        alertSettingsPort,
      );
      expect(sent).toHaveLength(0);

      // 3. Past 5m grace -> backup + model notify once, machine waits for 15m grace
      await evaluateAndNotifySystemAlerts(
        db,
        faulted(t0 + DEFAULT_ALERT_GRACE_MS),
        notify,
        alertSettingsPort,
      );
      expect(sent.map((n) => n.key)).toEqual(["backup_stale", "model_credentials_invalid"]);

      // 4. Repeat while still broken -> deduplicated (no duplicates)
      await evaluateAndNotifySystemAlerts(
        db,
        faulted(t0 + DEFAULT_ALERT_GRACE_MS + 60_000),
        notify,
        alertSettingsPort,
      );
      expect(sent).toHaveLength(2);

      // 5. Past 15m machine offline grace -> notifies once (idle offline machine ignored)
      await evaluateAndNotifySystemAlerts(
        db,
        faulted(t0 + MACHINE_OFFLINE_ALERT_GRACE_MS),
        notify,
        alertSettingsPort,
      );
      expect(sent.map((n) => n.key)).toEqual([
        "backup_stale",
        "model_credentials_invalid",
        "machine_offline_blocking:mach_secret_node_id",
      ]);
      // Redaction check: never include internal node ID in user-facing text
      expect(sent[2]!.text).not.toContain("mach_secret_node_id");

      // 6. Repeat all three faults -> still deduplicated at 3 total
      await evaluateAndNotifySystemAlerts(
        db,
        faulted(t0 + MACHINE_OFFLINE_ALERT_GRACE_MS + 600_000),
        notify,
        alertSettingsPort,
      );
      expect(sent).toHaveLength(3);

      // 7. Recovery clears state without emitting duplicate notice
      const tRecover = t0 + MACHINE_OFFLINE_ALERT_GRACE_MS + 900_000;
      await evaluateAndNotifySystemAlerts(db, healthy(tRecover), notify, alertSettingsPort);
      expect(sent).toHaveLength(3);

      // 8. Recurrence after recovery is detected as a fresh episode
      const tAgain = tRecover + 60_000;
      await evaluateAndNotifySystemAlerts(
        db,
        {
          now: tAgain,
          backup: { configured: true, latestVerifiedAtMs: null },
          model: { availability: "ready" },
          blockedMachines: [],
        },
        notify,
        alertSettingsPort,
      );
      expect(sent).toHaveLength(3);
      await evaluateAndNotifySystemAlerts(
        db,
        {
          now: tAgain + DEFAULT_ALERT_GRACE_MS,
          backup: { configured: true, latestVerifiedAtMs: null },
          model: { availability: "ready" },
          blockedMachines: [],
        },
        notify,
        alertSettingsPort,
      );
      expect(sent).toHaveLength(4);
      expect(sent[3]!.key).toBe("backup_stale");
      expect(sent[3]!.correlationId).not.toBe(sent[0]!.correlationId);
    });
  });

  it("stops uncontrolled model calls when daily token budget is exhausted and clarifies notice is not a cloud hard cap", async () => {
    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.parse("2026-12-29T09:00:00.000Z");
      const [dayStart] = localDayRange("Asia/Shanghai", now);
      await setSetting(db, "daily_token_limit", "100", now);
      await accrueUsage(
        db,
        {
          runId: "r_budget",
          requestId: "req_budget",
          sessionId: "main",
          source: "chat",
          inputTokens: 60,
          outputTokens: 50,
          totalTokens: 110,
        },
        dayStart,
        now,
      );

      const notify = vi.fn<(id: string, text: string) => Promise<void>>(async () => {});
      const complete = vi.fn(async () => {
        throw new Error("should not call upstream when budget exhausted");
      });
      const guard = new ModelGuard(db, {
        store: guardStore,
        now: () => now,
        timezone: "Asia/Shanghai",
        notify,
        recovered: async () => {},
        complete,
      });

      await expect(guard.check(true)).rejects.toMatchObject({ message: "daily_limit" });
      await expect(guard.check(true)).rejects.toMatchObject({ message: "daily_limit" });
      expect(complete).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0]?.[1]).toContain("非云账户硬上限");
    });
  });

  it("enforces concurrent task cap and backs off queued work when model is blocked", async () => {
    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.parse("2026-12-29T09:00:00.000Z");
      const started: string[] = [];

      const scheduler = new TaskScheduler({
        db,
        now: () => now,
        getModelAvailability: () => ({ availability: "ready" }),
        executeTaskRun: async (run) => {
          started.push(run.id);
        },
        cancelActiveRunsForTask: async () => {},
      });

      for (let i = 0; i < MAX_CONCURRENT_TASK_RUNS + 2; i++) {
        const task = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: `cap-${i}`,
            prompt: "noop",
            source: "user_request",
            status: "queued",
            targetChannel: "web",
            sourceChannel: "web",
          },
          now,
        );
        await enqueueTaskRunIdempotent(
          db,
          {
            taskId: task.id,
            dedupeKey: `cap-key-${i}`,
            triggerType: "background_task",
            triggerSource: "test",
            sourceChannel: "web",
            targetChannel: "web",
          },
          now,
        );
      }

      const first = await scheduler.drainQueue();
      expect(first.started).toBe(MAX_CONCURRENT_TASK_RUNS);
      expect(started).toHaveLength(MAX_CONCURRENT_TASK_RUNS);

      // With daily_limit backoff, remaining queued runs are deferred and do not spin
      const retryAt = now + 3600_000;
      const blockedScheduler = new TaskScheduler({
        db,
        now: () => now,
        getModelAvailability: () => ({ availability: "blocked", reason: "daily_limit", retryAt }),
        executeTaskRun: async (run) => {
          started.push(run.id);
        },
        cancelActiveRunsForTask: async () => {},
      });
      const deferred = await blockedScheduler.drainQueue();
      expect(deferred.blocked).toBe(true);
      expect(deferred.started).toBe(0);
      expect(deferred.retryAt).toBe(retryAt);
      expect(started).toHaveLength(MAX_CONCURRENT_TASK_RUNS);

      // Verify existing proactive outbox stays empty when no hub-level alert fired
      expect(await listRecentOutbox(db, 10)).toHaveLength(0);
    });
  });
});
