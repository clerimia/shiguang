import type {
  HealthDiagnosticEvent,
  HealthState,
  ModelAvailability,
  ModelFailureReason,
  SystemStatus,
} from "@shiguang/shared";
import {
  evaluateBackupFact,
  evaluateMachineDiagnosticFact,
  evaluateMachineStatusFact,
  evaluateModelDiagnosticFact,
  evaluateModelStatusFact,
  evaluateSchedulerFact,
  type MachineHealthNodeInput,
} from "./health-facts";

export interface ModelHealthConfigSnapshot {
  provider: string | null;
  availability: ModelAvailability;
  reason: ModelFailureReason | null;
  verifiedAt: number | null;
}

export interface BackupHealthSnapshot {
  configured: boolean;
  latestVerifiedAt: string | null;
  lastAttemptStatus: "in_progress" | "verified" | "failed" | null;
}

export interface BackupHealthCheck {
  status: HealthState;
  latency_ms: number;
  wired: boolean;
  verified_at: string | null;
  detail?: string;
  error_category?: string;
}

export interface HealthDiagnosticsReport {
  sqlite: { status: HealthState; latency_ms: number; error_category?: string };
  model: {
    status: HealthState;
    latency_ms: number;
    availability?: ModelAvailability;
    reason?: ModelFailureReason;
    circuit_open?: boolean;
    error_category?: string;
  };
  scheduler: {
    status: HealthState;
    latency_ms: number;
    pending_triggers?: number;
    running_runs?: number;
    alarm_scheduled?: boolean;
    error_category?: string;
  };
  backup: Omit<BackupHealthCheck, "verified_at"> & { verified_at?: string | null };
  feishu: {
    status: HealthState;
    latency_ms: number;
    enabled: boolean;
    error_category?: string;
  };
  machine: {
    status: HealthState;
    latency_ms: number;
    online_count: number;
    total_count: number;
    error_category?: string;
  };
  recent_events: HealthDiagnosticEvent[];
}

export interface DiagnosticsServiceDeps {
  ensureReady: () => Promise<void>;
  pingSqlite: () => Promise<void>;
  getAppVersion: () => string;
  now: () => number;
  wallNow?: () => number;
  readDiagnosticEvents: () => readonly HealthDiagnosticEvent[];
  readModelConfig: (now: number) => Promise<ModelHealthConfigSnapshot>;
  isModelHeld: () => Promise<boolean>;
  countEnabledTriggers: () => Promise<number>;
  countRunningRuns: () => Promise<number>;
  isAlarmScheduled: () => Promise<boolean>;
  isFeishuEnabled: () => Promise<boolean>;
  readLastFeishuEventStatus: () => Promise<string | null>;
  readMachineNodes: () => Promise<readonly MachineHealthNodeInput[]>;
  readBackupStatus: () => Promise<BackupHealthSnapshot>;
  isBackupWired: () => boolean;
}

/**
 * 诊断与系统状态的查询编排、故障降级及返回值组装。
 * 仅接收最小只读端口，不接触 DO 实例、Env、数据库句柄或原始凭据。
 */
export class DiagnosticsService {
  constructor(private readonly deps: DiagnosticsServiceDeps) {}

  /**
   * 详细健康诊断：按 sqlite → model → scheduler → feishu → machine → backup 顺序探测，
   * 仅 sqlite / ready 失败时短路为 unknown，其余单项异常就地降级并保留诊断事件快照。
   */
  async healthDiagnostics(): Promise<HealthDiagnosticsReport> {
    const sqliteStart = this.wallNow();
    let sqlite: HealthDiagnosticsReport["sqlite"];
    try {
      await this.deps.ensureReady();
      await this.deps.pingSqlite();
      sqlite = { status: "ok", latency_ms: this.elapsedSince(sqliteStart) };
    } catch {
      return {
        sqlite: {
          status: "degraded",
          latency_ms: this.elapsedSince(sqliteStart),
          error_category: "storage_sqlite",
        },
        model: { status: "unknown", latency_ms: 0 },
        scheduler: { status: "unknown", latency_ms: 0 },
        backup: {
          status: "unknown",
          latency_ms: 0,
          wired: false,
          detail: "not_wired",
        },
        feishu: { status: "unknown", latency_ms: 0, enabled: false },
        machine: {
          status: "unknown",
          latency_ms: 0,
          online_count: 0,
          total_count: 0,
        },
        recent_events: [...this.deps.readDiagnosticEvents()],
      };
    }

    const model = await this.checkModelDiagnostic();
    const scheduler = await this.checkSchedulerDiagnostic();
    const feishu = await this.checkFeishuDiagnostic();
    const machine = await this.checkMachineDiagnostic();
    const backup = await this.evaluateBackupHealth();

    return {
      sqlite,
      model,
      scheduler,
      backup,
      feishu,
      machine,
      recent_events: [...this.deps.readDiagnosticEvents()],
    };
  }

  /**
   * 设置页只读系统状态：sqlite 就绪后并发聚合备份、模型、调度与机器状态，
   * 保持与 healthDiagnostics 各自独立的读取时序及 DEF-06 口径差异。
   */
  async getSystemStatus(r2: HealthState = "unknown"): Promise<SystemStatus> {
    const now = this.deps.now();
    const checked_at = new Date(now).toISOString();

    try {
      await this.deps.ensureReady();
      await this.deps.pingSqlite();
    } catch {
      return {
        version: this.deps.getAppVersion(),
        checked_at,
        backup: { status: "unknown", verified_at: null },
        model: { status: "unknown", verified_at: null },
        scheduler: { status: "unknown" },
        machine: { status: "unknown", online_count: 0, total_count: 0 },
        storage: { sqlite: "degraded", r2 },
      };
    }

    const [backup, model, scheduler, machine] = await Promise.all([
      this.evaluateBackupHealth().then(({ status, verified_at }) => ({ status, verified_at })),
      this.checkModelStatus(now),
      this.checkSchedulerStatus(),
      this.checkMachineStatus(now),
    ]);

    return {
      version: this.deps.getAppVersion(),
      checked_at,
      backup,
      model,
      scheduler,
      machine,
      storage: { sqlite: "ok", r2 },
    };
  }

  private async checkModelDiagnostic(): Promise<HealthDiagnosticsReport["model"]> {
    const start = this.wallNow();
    try {
      const now = this.deps.now();
      const [config, held] = await Promise.all([
        this.deps.readModelConfig(now),
        this.deps.isModelHeld(),
      ]);
      // DEF-06：此处保留 healthDiagnostics 对 mock 及未校验 verifiedAt 新鲜度的既有 ok 口径。
      const fact = evaluateModelDiagnosticFact({
        provider: config.provider,
        availability: config.availability,
        reason: config.reason,
        held,
        verifiedAt: config.verifiedAt,
        now,
      });
      return {
        status: fact.status,
        latency_ms: this.elapsedSince(start),
        availability: fact.availability,
        ...(fact.reason ? { reason: fact.reason } : {}),
        circuit_open: fact.circuitOpen,
        ...(fact.errorCategory ? { error_category: fact.errorCategory } : {}),
      };
    } catch {
      return {
        status: "degraded",
        latency_ms: this.elapsedSince(start),
        error_category: "upstream_model",
      };
    }
  }

  private async checkSchedulerDiagnostic(): Promise<HealthDiagnosticsReport["scheduler"]> {
    const start = this.wallNow();
    try {
      const [pendingTriggers, runningRuns, alarmScheduled] = await Promise.all([
        this.deps.countEnabledTriggers(),
        this.deps.countRunningRuns(),
        this.deps.isAlarmScheduled(),
      ]);
      const fact = evaluateSchedulerFact({
        pendingTriggers,
        runningRuns,
        alarmScheduled,
      });
      return {
        status: fact.status,
        latency_ms: this.elapsedSince(start),
        pending_triggers: fact.pendingTriggers,
        running_runs: fact.runningRuns,
        alarm_scheduled: fact.alarmScheduled,
        ...(fact.errorCategory ? { error_category: fact.errorCategory } : {}),
      };
    } catch {
      return {
        status: "degraded",
        latency_ms: this.elapsedSince(start),
        error_category: "storage_sqlite",
      };
    }
  }

  private async checkFeishuDiagnostic(): Promise<HealthDiagnosticsReport["feishu"]> {
    const start = this.wallNow();
    try {
      if (!(await this.deps.isFeishuEnabled())) {
        return {
          status: "unknown",
          latency_ms: this.elapsedSince(start),
          enabled: false,
        };
      }
      const lastStatus = await this.deps.readLastFeishuEventStatus();
      const status: HealthState =
        lastStatus === "failed" ? "degraded" : lastStatus !== null ? "ok" : "unknown";
      return {
        status,
        latency_ms: this.elapsedSince(start),
        enabled: true,
        ...(status === "degraded" ? { error_category: "upstream_feishu" } : {}),
      };
    } catch {
      return {
        status: "degraded",
        latency_ms: this.elapsedSince(start),
        enabled: true,
        error_category: "upstream_feishu",
      };
    }
  }

  private async checkMachineDiagnostic(): Promise<HealthDiagnosticsReport["machine"]> {
    const start = this.wallNow();
    try {
      const nodes = await this.deps.readMachineNodes();
      const fact = evaluateMachineDiagnosticFact(nodes, this.deps.now());
      return {
        status: fact.status,
        latency_ms: this.elapsedSince(start),
        online_count: fact.onlineCount,
        total_count: fact.totalCount,
        ...(fact.errorCategory ? { error_category: fact.errorCategory } : {}),
      };
    } catch {
      return {
        status: "degraded",
        latency_ms: this.elapsedSince(start),
        online_count: 0,
        total_count: 0,
        error_category: "machine",
      };
    }
  }

  private async evaluateBackupHealth(): Promise<BackupHealthCheck> {
    const start = this.wallNow();
    const now = this.deps.now();
    try {
      const backup = await this.deps.readBackupStatus();
      const fact = evaluateBackupFact({
        configured: backup.configured,
        latestVerifiedAt: backup.latestVerifiedAt,
        lastAttemptStatus: backup.lastAttemptStatus,
        now,
      });
      return {
        status: fact.status,
        latency_ms: this.elapsedSince(start),
        wired: fact.wired,
        verified_at: fact.verifiedAt,
        ...(fact.detail ? { detail: fact.detail } : {}),
        ...(fact.errorCategory ? { error_category: fact.errorCategory } : {}),
      };
    } catch {
      // 备份状态读取异常时仍需回退检测隔离桶接线，避免误报 not_wired 或泄漏原始错误。
      return {
        status: "degraded",
        latency_ms: this.elapsedSince(start),
        wired: this.deps.isBackupWired(),
        verified_at: null,
        error_category: "backup",
      };
    }
  }

  private async checkModelStatus(now: number): Promise<SystemStatus["model"]> {
    try {
      const [config, held] = await Promise.all([
        this.deps.readModelConfig(now),
        this.deps.isModelHeld(),
      ]);
      // DEF-06：此处保留 getSystemStatus 对 mock 返回 unknown 且要求 verifiedAt 新鲜的既有口径。
      const fact = evaluateModelStatusFact({
        provider: config.provider,
        availability: config.availability,
        reason: config.reason,
        held,
        verifiedAt: config.verifiedAt,
        now,
      });
      return { status: fact.status, verified_at: fact.verifiedAt };
    } catch {
      return { status: "degraded", verified_at: null };
    }
  }

  private async checkSchedulerStatus(): Promise<SystemStatus["scheduler"]> {
    try {
      const [pendingTriggers, alarmScheduled] = await Promise.all([
        this.deps.countEnabledTriggers(),
        this.deps.isAlarmScheduled(),
      ]);
      const fact = evaluateSchedulerFact({
        pendingTriggers,
        alarmScheduled,
      });
      return { status: fact.status };
    } catch {
      return { status: "degraded" };
    }
  }

  private async checkMachineStatus(now: number): Promise<SystemStatus["machine"]> {
    try {
      const nodes = await this.deps.readMachineNodes();
      const fact = evaluateMachineStatusFact(nodes, now);
      return {
        status: fact.status,
        online_count: fact.onlineCount,
        total_count: fact.totalCount,
      };
    } catch {
      return { status: "degraded", online_count: 0, total_count: 0 };
    }
  }

  private wallNow(): number {
    return (this.deps.wallNow ?? Date.now)();
  }

  private elapsedSince(start: number): number {
    return Math.max(0, this.wallNow() - start);
  }
}
