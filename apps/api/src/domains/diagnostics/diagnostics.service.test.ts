import type { HealthDiagnosticEvent } from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import {
  DiagnosticsService,
  HEALTH_FRESHNESS_WINDOW_MS,
  type DiagnosticsServiceDeps,
} from "./index";

const NOW = Date.parse("2027-01-02T08:00:00.000Z");
const FRESH_MS = NOW - 60_000;
const STALE_MS = NOW - HEALTH_FRESHNESS_WINDOW_MS - 60_000;
const FRESH_ISO = new Date(FRESH_MS).toISOString();

function createEvent(id: string): HealthDiagnosticEvent {
  return {
    correlation_id: id,
    timestamp: FRESH_ISO,
    event: "machine.connected",
    error_category: "none",
    duration_ms: 12,
    summary: `event ${id}`,
  };
}

function createHealthyDeps(
  overrides: Partial<DiagnosticsServiceDeps> = {},
): DiagnosticsServiceDeps {
  return {
    ensureReady: vi.fn(async () => {}),
    pingSqlite: vi.fn(async () => {}),
    getAppVersion: vi.fn(() => "0.1.0-test"),
    now: vi.fn(() => NOW),
    wallNow: vi.fn(() => NOW),
    readDiagnosticEvents: vi.fn(() => [createEvent("evt_1")]),
    readModelConfig: vi.fn(async () => ({
      provider: "openai",
      availability: "ready" as const,
      reason: null,
      verifiedAt: FRESH_MS,
    })),
    isModelHeld: vi.fn(async () => false),
    countEnabledTriggers: vi.fn(async () => 1),
    countRunningRuns: vi.fn(async () => 2),
    isAlarmScheduled: vi.fn(async () => true),
    isFeishuEnabled: vi.fn(async () => true),
    readLastFeishuEventStatus: vi.fn(async () => "processed"),
    readMachineNodes: vi.fn(async () => [
      { enabled: true, status: "online", lastHeartbeatAt: FRESH_ISO },
    ]),
    readBackupStatus: vi.fn(async () => ({
      configured: true,
      latestVerifiedAt: FRESH_ISO,
      lastAttemptStatus: "verified" as const,
    })),
    isBackupWired: vi.fn(() => true),
    ...overrides,
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("DiagnosticsService", () => {
  it("runs healthDiagnostics probes sequentially and preserves diagnostic event snapshots", async () => {
    const order: string[] = [];
    const events = [createEvent("evt_initial")];
    let wall = 1000;
    const deps = createHealthyDeps({
      wallNow: () => {
        wall += 5;
        return wall;
      },
      readDiagnosticEvents: () => events,
      ensureReady: async () => {
        order.push("ready");
      },
      pingSqlite: async () => {
        order.push("sqlite");
      },
      readModelConfig: async () => {
        order.push("model");
        return { provider: "openai", availability: "ready", reason: null, verifiedAt: FRESH_MS };
      },
      isModelHeld: async () => {
        order.push("model_held");
        return false;
      },
      countEnabledTriggers: async () => {
        order.push("triggers");
        return 1;
      },
      countRunningRuns: async () => {
        order.push("runs");
        return 2;
      },
      isAlarmScheduled: async () => {
        order.push("alarm");
        return true;
      },
      isFeishuEnabled: async () => {
        order.push("feishu_enabled");
        return true;
      },
      readLastFeishuEventStatus: async () => {
        order.push("feishu_event");
        return "processed";
      },
      readMachineNodes: async () => {
        order.push("machine");
        return [{ enabled: true, status: "online", lastHeartbeatAt: FRESH_ISO }];
      },
      readBackupStatus: async () => {
        order.push("backup");
        return { configured: true, latestVerifiedAt: FRESH_ISO, lastAttemptStatus: "verified" };
      },
    });

    const report = await new DiagnosticsService(deps).healthDiagnostics();
    expect(order).toEqual([
      "ready",
      "sqlite",
      "model",
      "model_held",
      "triggers",
      "runs",
      "alarm",
      "feishu_enabled",
      "feishu_event",
      "machine",
      "backup",
    ]);
    expect(report.sqlite).toMatchObject({ status: "ok", latency_ms: 5 });
    expect(report.model).toMatchObject({
      status: "ok",
      availability: "ready",
      circuit_open: false,
    });
    expect(report.scheduler).toMatchObject({
      status: "ok",
      pending_triggers: 1,
      running_runs: 2,
      alarm_scheduled: true,
    });
    expect(report.feishu).toMatchObject({ status: "ok", enabled: true });
    expect(report.machine).toMatchObject({ status: "ok", online_count: 1, total_count: 1 });
    expect(report.backup).toMatchObject({
      status: "ok",
      wired: true,
      verified_at: FRESH_ISO,
    });

    // 快照隔离：返回后修改源数组或返回数组不得互相污染。
    events.push(createEvent("evt_later"));
    report.recent_events.pop();
    expect(report.recent_events).toHaveLength(0);
    expect(events).toHaveLength(2);
    const secondReport = await new DiagnosticsService(deps).healthDiagnostics();
    expect(secondReport.recent_events.map((e) => e.correlation_id)).toEqual([
      "evt_initial",
      "evt_later",
    ]);
  });

  it("runs getSystemStatus probes concurrently after sqlite ping without querying running runs or Feishu", async () => {
    const started: string[] = [];
    const backupGate = createDeferred();
    const modelGate = createDeferred();
    const schedGate = createDeferred();
    const machineGate = createDeferred();

    const deps = createHealthyDeps({
      readBackupStatus: async () => {
        started.push("backup");
        await backupGate.promise;
        return { configured: true, latestVerifiedAt: FRESH_ISO, lastAttemptStatus: "verified" };
      },
      readModelConfig: async () => {
        started.push("model");
        await modelGate.promise;
        return { provider: "openai", availability: "ready", reason: null, verifiedAt: FRESH_MS };
      },
      countEnabledTriggers: async () => {
        started.push("scheduler");
        await schedGate.promise;
        return 1;
      },
      readMachineNodes: async () => {
        started.push("machine");
        await machineGate.promise;
        return [{ enabled: true, status: "online", lastHeartbeatAt: FRESH_ISO }];
      },
    });

    const pending = new DiagnosticsService(deps).getSystemStatus("ok");
    await Promise.resolve();
    await Promise.resolve();
    expect(started.sort()).toEqual(["backup", "machine", "model", "scheduler"]);

    backupGate.resolve();
    modelGate.resolve();
    schedGate.resolve();
    machineGate.resolve();

    const status = await pending;
    expect(status).toEqual({
      version: "0.1.0-test",
      checked_at: new Date(NOW).toISOString(),
      backup: { status: "ok", verified_at: FRESH_ISO },
      model: { status: "ok", verified_at: FRESH_ISO },
      scheduler: { status: "ok" },
      machine: { status: "ok", online_count: 1, total_count: 1 },
      storage: { sqlite: "ok", r2: "ok" },
    });
    expect(deps.countRunningRuns).not.toHaveBeenCalled();
    expect(deps.isFeishuEnabled).not.toHaveBeenCalled();
    expect(deps.readLastFeishuEventStatus).not.toHaveBeenCalled();
  });

  it("short-circuits both entry points when ready or sqlite ping fails without calling downstream probes", async () => {
    for (const failStage of ["ready", "ping"] as const) {
      const secretError = new Error("SQLite failed: sk-secret-db-password /private/do.sqlite");
      const deps = createHealthyDeps({
        ensureReady: vi.fn(async () => {
          if (failStage === "ready") throw secretError;
        }),
        pingSqlite: vi.fn(async () => {
          if (failStage === "ping") throw secretError;
        }),
      });
      const service = new DiagnosticsService(deps);

      const diag = await service.healthDiagnostics();
      expect(diag).toEqual({
        sqlite: { status: "degraded", latency_ms: 0, error_category: "storage_sqlite" },
        model: { status: "unknown", latency_ms: 0 },
        scheduler: { status: "unknown", latency_ms: 0 },
        backup: { status: "unknown", latency_ms: 0, wired: false, detail: "not_wired" },
        feishu: { status: "unknown", latency_ms: 0, enabled: false },
        machine: { status: "unknown", latency_ms: 0, online_count: 0, total_count: 0 },
        recent_events: [createEvent("evt_1")],
      });
      expect(Object.hasOwn(diag.backup, "verified_at")).toBe(false);

      const status = await service.getSystemStatus("degraded");
      expect(status).toEqual({
        version: "0.1.0-test",
        checked_at: new Date(NOW).toISOString(),
        backup: { status: "unknown", verified_at: null },
        model: { status: "unknown", verified_at: null },
        scheduler: { status: "unknown" },
        machine: { status: "unknown", online_count: 0, total_count: 0 },
        storage: { sqlite: "degraded", r2: "degraded" },
      });

      const serialized = JSON.stringify({ diag, status });
      expect(serialized).not.toContain("sk-secret-db-password");
      expect(serialized).not.toContain("/private/do.sqlite");
      expect(deps.readModelConfig).not.toHaveBeenCalled();
      expect(deps.countEnabledTriggers).not.toHaveBeenCalled();
      expect(deps.isFeishuEnabled).not.toHaveBeenCalled();
      expect(deps.readMachineNodes).not.toHaveBeenCalled();
      expect(deps.readBackupStatus).not.toHaveBeenCalled();
      if (failStage === "ready") {
        expect(deps.pingSqlite).not.toHaveBeenCalled();
      }
    }
  });

  it("isolates individual dependency failures, falls back backup wiring, and redacts raw errors", async () => {
    const boom = (tag: string) => new Error(`${tag} sk-secret-token https://internal.example/x`);

    const modelFail = new DiagnosticsService(
      createHealthyDeps({
        readModelConfig: async () => {
          throw boom("model");
        },
      }),
    );
    const modelDiag = await modelFail.healthDiagnostics();
    const modelStatus = await modelFail.getSystemStatus("ok");
    expect(modelDiag.model).toEqual({
      status: "degraded",
      latency_ms: 0,
      error_category: "upstream_model",
    });
    expect(modelDiag.scheduler.status).toBe("ok");
    expect(modelDiag.backup.status).toBe("ok");
    expect(modelStatus.model).toEqual({ status: "degraded", verified_at: null });
    expect(modelStatus.scheduler.status).toBe("ok");

    const schedFail = new DiagnosticsService(
      createHealthyDeps({
        isAlarmScheduled: async () => {
          throw boom("alarm");
        },
      }),
    );
    expect((await schedFail.healthDiagnostics()).scheduler).toEqual({
      status: "degraded",
      latency_ms: 0,
      error_category: "storage_sqlite",
    });
    expect((await schedFail.getSystemStatus("ok")).scheduler).toEqual({ status: "degraded" });

    const feishuFail = new DiagnosticsService(
      createHealthyDeps({
        readLastFeishuEventStatus: async () => {
          throw boom("feishu");
        },
      }),
    );
    const feishuDiag = await feishuFail.healthDiagnostics();
    expect(feishuDiag.feishu).toEqual({
      status: "degraded",
      latency_ms: 0,
      enabled: true,
      error_category: "upstream_feishu",
    });
    expect(feishuDiag.machine.status).toBe("ok");

    const machineFail = new DiagnosticsService(
      createHealthyDeps({
        readMachineNodes: async () => {
          throw boom("machine");
        },
      }),
    );
    expect((await machineFail.healthDiagnostics()).machine).toEqual({
      status: "degraded",
      latency_ms: 0,
      online_count: 0,
      total_count: 0,
      error_category: "machine",
    });
    expect((await machineFail.getSystemStatus("ok")).machine).toEqual({
      status: "degraded",
      online_count: 0,
      total_count: 0,
    });

    for (const wired of [true, false]) {
      const backupFail = new DiagnosticsService(
        createHealthyDeps({
          readBackupStatus: async () => {
            throw boom("backup");
          },
          isBackupWired: () => wired,
        }),
      );
      const bDiag = await backupFail.healthDiagnostics();
      const bStatus = await backupFail.getSystemStatus("ok");
      expect(bDiag.backup).toEqual({
        status: "degraded",
        latency_ms: 0,
        wired,
        verified_at: null,
        error_category: "backup",
      });
      expect(bStatus.backup).toEqual({ status: "degraded", verified_at: null });
      const raw = JSON.stringify({ bDiag, bStatus });
      expect(raw).not.toContain("sk-secret-token");
      expect(raw).not.toContain("internal.example");
    }
  });

  it("handles Feishu disabled, empty history, and failed event states without extra queries when disabled", async () => {
    const disabledDeps = createHealthyDeps({ isFeishuEnabled: vi.fn(async () => false) });
    expect((await new DiagnosticsService(disabledDeps).healthDiagnostics()).feishu).toEqual({
      status: "unknown",
      latency_ms: 0,
      enabled: false,
    });
    expect(disabledDeps.readLastFeishuEventStatus).not.toHaveBeenCalled();

    const emptyDeps = createHealthyDeps({ readLastFeishuEventStatus: async () => null });
    expect((await new DiagnosticsService(emptyDeps).healthDiagnostics()).feishu).toEqual({
      status: "unknown",
      latency_ms: 0,
      enabled: true,
    });

    const emptyStatusDeps = createHealthyDeps({ readLastFeishuEventStatus: async () => "" });
    expect((await new DiagnosticsService(emptyStatusDeps).healthDiagnostics()).feishu).toEqual({
      status: "ok",
      latency_ms: 0,
      enabled: true,
    });

    const failedDeps = createHealthyDeps({ readLastFeishuEventStatus: async () => "failed" });
    expect((await new DiagnosticsService(failedDeps).healthDiagnostics()).feishu).toEqual({
      status: "degraded",
      latency_ms: 0,
      enabled: true,
      error_category: "upstream_feishu",
    });
  });

  it("preserves DEF-06 model status differences between healthDiagnostics and getSystemStatus", async () => {
    const check = async (
      model: Awaited<ReturnType<DiagnosticsServiceDeps["readModelConfig"]>>,
      held = false,
    ) => {
      const service = new DiagnosticsService(
        createHealthyDeps({
          readModelConfig: async () => model,
          isModelHeld: async () => held,
        }),
      );
      return {
        diag: (await service.healthDiagnostics()).model,
        status: (await service.getSystemStatus("ok")).model,
      };
    };

    const mockRes = await check({
      provider: "mock",
      availability: "ready",
      reason: null,
      verifiedAt: FRESH_MS,
    });
    expect(mockRes.diag.status).toBe("ok");
    expect(mockRes.status).toEqual({ status: "unknown", verified_at: null });

    const staleRes = await check({
      provider: "openai",
      availability: "ready",
      reason: null,
      verifiedAt: STALE_MS,
    });
    expect(staleRes.diag.status).toBe("ok");
    expect(staleRes.status).toEqual({
      status: "unknown",
      verified_at: new Date(STALE_MS).toISOString(),
    });

    const missingVerifiedAtRes = await check({
      provider: "openai",
      availability: "ready",
      reason: null,
      verifiedAt: null,
    });
    expect(missingVerifiedAtRes.diag.status).toBe("ok");
    expect(missingVerifiedAtRes.status).toEqual({ status: "unknown", verified_at: null });

    const freshRes = await check({
      provider: "openai",
      availability: "ready",
      reason: null,
      verifiedAt: FRESH_MS,
    });
    expect(freshRes.diag.status).toBe("ok");
    expect(freshRes.status).toEqual({ status: "ok", verified_at: FRESH_ISO });

    const heldRes = await check(
      { provider: "openai", availability: "ready", reason: null, verifiedAt: FRESH_MS },
      true,
    );
    expect(heldRes.diag).toMatchObject({
      status: "degraded",
      circuit_open: true,
      error_category: "upstream_model",
    });
    expect(heldRes.status).toEqual({ status: "degraded", verified_at: FRESH_ISO });
  });

  it("reports scheduler degraded when enabled triggers lack an alarm and keeps machine status rules separate", async () => {
    const staleIso = new Date(STALE_MS).toISOString();
    const service = new DiagnosticsService(
      createHealthyDeps({
        countEnabledTriggers: async () => 3,
        countRunningRuns: async () => 1,
        isAlarmScheduled: async () => false,
        readMachineNodes: async () => [
          {
            enabled: true,
            status: "online",
            lastHeartbeatAt: staleIso,
            ...({
              nodeId: "mach_hidden",
              hostname: "secret-vps",
              workspace: "/root/private",
            } as object),
          },
        ],
      }),
    );

    const diag = await service.healthDiagnostics();
    const status = await service.getSystemStatus("ok");

    expect(diag.scheduler).toEqual({
      status: "degraded",
      latency_ms: 0,
      pending_triggers: 3,
      running_runs: 1,
      alarm_scheduled: false,
      error_category: "internal",
    });
    expect(status.scheduler).toEqual({ status: "degraded" });

    expect(diag.machine).toEqual({
      status: "ok",
      latency_ms: 0,
      online_count: 1,
      total_count: 1,
    });
    expect(status.machine).toEqual({
      status: "unknown",
      online_count: 0,
      total_count: 1,
    });

    const serialized = JSON.stringify({ diag, status });
    expect(serialized).not.toContain("mach_hidden");
    expect(serialized).not.toContain("secret-vps");
    expect(serialized).not.toContain("/root/private");
  });
});
