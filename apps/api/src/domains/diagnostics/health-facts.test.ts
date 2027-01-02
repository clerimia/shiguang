import { describe, expect, it, vi } from "vitest";
import type { SqliteDatabase, SqliteExecutor } from "../../durable/sqlite";
import {
  DEFAULT_ALERT_GRACE_MS,
  SYSTEM_ALERTS_STATE_KEY,
  evaluateAndNotifySystemAlerts,
  type SystemAlertSettingsPort,
} from "../../durable/system-alerts";
import {
  HEALTH_FRESHNESS_WINDOW_MS,
  evaluateBackupFact,
  evaluateMachineDiagnosticFact,
  evaluateMachineStatusFact,
  evaluateModelDiagnosticFact,
  evaluateModelStatusFact,
  evaluateSchedulerFact,
  sanitizeErrorCategory,
} from "./index";

const NOW = Date.parse("2027-01-02T08:00:00.000Z");

describe("diagnostics health facts", () => {
  it("marks scheduler degraded when enabled triggers exist without a scheduled alarm", () => {
    expect(
      evaluateSchedulerFact({ pendingTriggers: 2, runningRuns: 1, alarmScheduled: false }),
    ).toEqual({
      status: "degraded",
      stalled: true,
      pendingTriggers: 2,
      runningRuns: 1,
      alarmScheduled: false,
      errorCategory: "internal",
    });

    expect(
      evaluateSchedulerFact({ pendingTriggers: 2, runningRuns: 0, alarmScheduled: true }),
    ).toEqual({
      status: "ok",
      stalled: false,
      pendingTriggers: 2,
      runningRuns: 0,
      alarmScheduled: true,
    });

    expect(evaluateSchedulerFact({ pendingTriggers: 0, alarmScheduled: false })).toEqual({
      status: "ok",
      stalled: false,
      pendingTriggers: 0,
      runningRuns: 0,
      alarmScheduled: false,
    });
  });

  it("preserves DEF-06 mock and verifiedAt freshness differences between healthDiagnostics and getSystemStatus", () => {
    const freshAt = NOW - 60_000;
    const staleAt = NOW - HEALTH_FRESHNESS_WINDOW_MS - 60_000;

    // 1. mock provider: healthDiagnostics => ok, getSystemStatus => unknown / verified_at: null
    const mockInput = {
      provider: "mock",
      availability: "ready" as const,
      held: false,
      verifiedAt: freshAt,
      now: NOW,
    };
    expect(evaluateModelDiagnosticFact(mockInput).status).toBe("ok");
    expect(evaluateModelStatusFact(mockInput)).toEqual({ status: "unknown", verifiedAt: null });

    // 2. ready with stale verifiedAt: healthDiagnostics => ok, getSystemStatus => unknown
    const staleInput = {
      provider: "openai",
      availability: "ready" as const,
      held: false,
      verifiedAt: staleAt,
      now: NOW,
    };
    expect(evaluateModelDiagnosticFact(staleInput).status).toBe("ok");
    expect(evaluateModelStatusFact(staleInput)).toEqual({
      status: "unknown",
      verifiedAt: new Date(staleAt).toISOString(),
    });

    // 3. ready with missing verifiedAt: healthDiagnostics => ok, getSystemStatus => unknown
    const unverifiedTimeInput = {
      provider: "openai",
      availability: "ready" as const,
      held: false,
      verifiedAt: null,
      now: NOW,
    };
    expect(evaluateModelDiagnosticFact(unverifiedTimeInput).status).toBe("ok");
    expect(evaluateModelStatusFact(unverifiedTimeInput)).toEqual({
      status: "unknown",
      verifiedAt: null,
    });

    // 4. ready with fresh verifiedAt: both => ok
    const freshInput = {
      provider: "openai",
      availability: "ready" as const,
      held: false,
      verifiedAt: freshAt,
      now: NOW,
    };
    expect(evaluateModelDiagnosticFact(freshInput).status).toBe("ok");
    expect(evaluateModelStatusFact(freshInput)).toEqual({
      status: "ok",
      verifiedAt: new Date(freshAt).toISOString(),
    });

    // 5. blocked / held: both => degraded, diagnostic keeps error category mapping
    const authBlocked = evaluateModelDiagnosticFact({
      provider: "openai",
      availability: "blocked",
      reason: "auth_failed",
      held: false,
      verifiedAt: freshAt,
      now: NOW,
    });
    expect(authBlocked).toMatchObject({ status: "degraded", errorCategory: "auth" });
    expect(
      evaluateModelStatusFact({
        provider: "openai",
        availability: "blocked",
        reason: "auth_failed",
        held: false,
        verifiedAt: freshAt,
        now: NOW,
      }),
    ).toEqual({
      status: "degraded",
      verifiedAt: new Date(freshAt).toISOString(),
    });
    expect(
      evaluateModelDiagnosticFact({
        provider: "openai",
        availability: "blocked",
        reason: "daily_limit",
        held: false,
        verifiedAt: null,
        now: NOW,
      }).errorCategory,
    ).toBe("quota");
    expect(
      evaluateModelDiagnosticFact({
        provider: "openai",
        availability: "blocked",
        reason: "rate_limited",
        held: true,
        verifiedAt: null,
        now: NOW,
      }),
    ).toMatchObject({ status: "degraded", circuitOpen: true, errorCategory: "rate_limit" });
  });

  it("projects backup and machine freshness consistently without leaking identifiers", () => {
    const freshIso = new Date(NOW - 60_000).toISOString();
    const staleIso = new Date(NOW - HEALTH_FRESHNESS_WINDOW_MS - 60_000).toISOString();

    expect(
      evaluateBackupFact({
        configured: false,
        latestVerifiedAt: freshIso,
        lastAttemptStatus: "verified",
        now: NOW,
      }),
    ).toEqual({
      status: "unknown",
      wired: false,
      verifiedAt: freshIso,
      detail: "not_wired",
    });

    expect(
      evaluateBackupFact({
        configured: true,
        latestVerifiedAt: freshIso,
        lastAttemptStatus: "verified",
        now: NOW,
      }),
    ).toEqual({
      status: "ok",
      wired: true,
      verifiedAt: freshIso,
    });

    expect(
      evaluateBackupFact({
        configured: true,
        latestVerifiedAt: staleIso,
        lastAttemptStatus: "verified",
        now: NOW,
      }),
    ).toEqual({
      status: "unknown",
      wired: true,
      verifiedAt: staleIso,
    });

    expect(
      evaluateBackupFact({
        configured: true,
        latestVerifiedAt: freshIso,
        lastAttemptStatus: "failed",
        now: NOW,
      }),
    ).toEqual({
      status: "degraded",
      wired: true,
      verifiedAt: freshIso,
      errorCategory: "backup",
    });

    const nodes = [
      {
        enabled: true,
        status: "online",
        lastHeartbeatAt: staleIso,
        nodeId: "mach_secret_01",
        hostname: "private-vps.local",
        workspace: "/root/secret",
      },
      {
        enabled: false,
        status: "offline",
        lastHeartbeatAt: null,
        nodeId: "mach_secret_02",
      },
    ];
    const diagMachine = evaluateMachineDiagnosticFact(nodes, NOW);
    const statusMachine = evaluateMachineStatusFact(nodes, NOW);

    expect(diagMachine).toEqual({ status: "ok", onlineCount: 1, totalCount: 2 });
    expect(statusMachine).toEqual({ status: "unknown", onlineCount: 0, totalCount: 2 });
    const serialized = JSON.stringify({ diagMachine, statusMachine });
    expect(serialized).not.toContain("mach_secret_01");
    expect(serialized).not.toContain("private-vps.local");
    expect(serialized).not.toContain("/root/secret");
  });

  it("redacts raw error strings and rejects arbitrary error categories", () => {
    expect(sanitizeErrorCategory("upstream_model")).toBe("upstream_model");
    expect(sanitizeErrorCategory(undefined)).toBeUndefined();
    expect(sanitizeErrorCategory("")).toBeUndefined();
    expect(sanitizeErrorCategory("Error: sk-secret-12345 at /private/path")).toBe("internal");

    const invalidBackup = evaluateBackupFact({
      configured: true,
      latestVerifiedAt: "not-a-timestamp-sk-secret-token",
      lastAttemptStatus: "failed",
      now: NOW,
    });
    expect(invalidBackup).toEqual({
      status: "degraded",
      wired: true,
      verifiedAt: null,
      errorCategory: "backup",
    });
    expect(JSON.stringify(invalidBackup)).not.toContain("sk-secret-token");
  });

  it("decouples system alert state persistence via injected SystemAlertSettingsPort", async () => {
    const store = new Map<string, string>();
    const tx = {} as SqliteExecutor;
    const db = {
      transaction: async <T>(fn: (executor: SqliteExecutor) => Promise<T>) => fn(tx),
    } as unknown as SqliteDatabase;

    const settings: SystemAlertSettingsPort = {
      getSetting: vi.fn(async (_db, key) => store.get(key) ?? null),
      setSetting: vi.fn(async (_db, key, value) => {
        store.set(key, String(value));
      }),
    };
    const notify = vi.fn(async () => {});
    const faultInput = (now: number) => ({
      now,
      backup: { configured: true, latestVerifiedAtMs: null },
      model: { availability: "ready" as const },
      blockedMachines: [],
    });

    const first = await evaluateAndNotifySystemAlerts(db, faultInput(NOW), notify, settings);
    expect(first).toHaveLength(0);
    expect(settings.getSetting).toHaveBeenCalledWith(tx, SYSTEM_ALERTS_STATE_KEY);
    expect(settings.setSetting).toHaveBeenCalledTimes(1);

    const second = await evaluateAndNotifySystemAlerts(
      db,
      faultInput(NOW + DEFAULT_ALERT_GRACE_MS),
      notify,
      settings,
    );
    expect(second.map((n) => n.key)).toEqual(["backup_stale"]);
    expect(notify).toHaveBeenCalledOnce();
    expect(settings.setSetting).toHaveBeenCalledTimes(2);
  });
});
