import type { HealthState, ModelAvailability, ModelFailureReason } from "@shiguang/shared";

/** 健康与系统状态共用的新鲜度窗口（24 小时）。 */
export const HEALTH_FRESHNESS_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 允许出现在诊断输出中的错误分类白名单（禁止透传原始错误文本、路径或凭据）。 */
export const HEALTH_ERROR_CATEGORIES = [
  "auth",
  "backup",
  "config",
  "internal",
  "machine",
  "quota",
  "rate_limit",
  "storage_r2",
  "storage_sqlite",
  "upstream_feishu",
  "upstream_model",
] as const;

export type HealthErrorCategory = (typeof HEALTH_ERROR_CATEGORIES)[number];

const HEALTH_ERROR_CATEGORY_SET = new Set<string>(HEALTH_ERROR_CATEGORIES);

/** 仅放行白名单错误分类，其余一律归入 internal，避免泄出上游原文或私钥信息。 */
export function sanitizeErrorCategory(value: unknown): HealthErrorCategory | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return HEALTH_ERROR_CATEGORY_SET.has(value) ? (value as HealthErrorCategory) : "internal";
}

/** 判断时间戳是否在 [now - freshMs, now] 窗口内。 */
export function isTimestampFresh(
  ms: number | null | undefined,
  now: number,
  freshMs = HEALTH_FRESHNESS_WINDOW_MS,
): ms is number {
  return typeof ms === "number" && Number.isFinite(ms) && ms <= now && now - ms <= freshMs;
}

/** 将毫秒时间戳转为 ISO 字符串；非有限值返回 null。 */
export function toVerifiedAtIso(ms: number | null | undefined): string | null {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** 解析 ISO 字符串验证时间；非法值归一化为 null，避免暴露脏字符串。 */
export function parseVerifiedTimestamp(raw: string | null | undefined): {
  verifiedAt: string | null;
  ms: number | null;
} {
  if (typeof raw !== "string" || !raw) return { verifiedAt: null, ms: null };
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return { verifiedAt: null, ms: null };
  return { verifiedAt: raw, ms };
}

/* ------------------------------------------------------------------ */
/* Scheduler                                                           */
/* ------------------------------------------------------------------ */

export interface SchedulerFactInput {
  pendingTriggers: number;
  runningRuns?: number;
  alarmScheduled: boolean;
}

export interface SchedulerFact {
  status: HealthState;
  stalled: boolean;
  pendingTriggers: number;
  runningRuns: number;
  alarmScheduled: boolean;
  errorCategory?: HealthErrorCategory;
}

/**
 * 调度器健康事实：存在已启用触发器但未挂载 DO Alarm 时视为停摆（degraded）。
 * healthDiagnostics 与 getSystemStatus 共用同一判定口径。
 */
export function evaluateSchedulerFact(input: SchedulerFactInput): SchedulerFact {
  const pendingTriggers = Number.isFinite(input.pendingTriggers)
    ? Math.max(0, Math.floor(input.pendingTriggers))
    : 0;
  const runningRuns =
    typeof input.runningRuns === "number" && Number.isFinite(input.runningRuns)
      ? Math.max(0, Math.floor(input.runningRuns))
      : 0;
  const alarmScheduled = Boolean(input.alarmScheduled);
  const stalled = pendingTriggers > 0 && !alarmScheduled;
  return {
    status: stalled ? "degraded" : "ok",
    stalled,
    pendingTriggers,
    runningRuns,
    alarmScheduled,
    ...(stalled ? { errorCategory: "internal" as const } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Backup                                                              */
/* ------------------------------------------------------------------ */

export interface BackupFactInput {
  configured: boolean;
  latestVerifiedAt: string | null;
  lastAttemptStatus?: "in_progress" | "verified" | "failed" | null;
  now: number;
  freshMs?: number;
}

export interface BackupFact {
  status: HealthState;
  wired: boolean;
  verifiedAt: string | null;
  detail?: "not_wired";
  errorCategory?: HealthErrorCategory;
}

/**
 * 备份健康事实投影：仅输出脱敏状态、wired 标记与校验时间，
 * 绝不透传备份对象路径、key_id 或底层 error_code。
 */
export function evaluateBackupFact(input: BackupFactInput): BackupFact {
  const parsed = parseVerifiedTimestamp(input.latestVerifiedAt);
  const fresh = isTimestampFresh(parsed.ms, input.now, input.freshMs);
  const status: HealthState = !input.configured
    ? "unknown"
    : input.lastAttemptStatus === "failed"
      ? "degraded"
      : fresh
        ? "ok"
        : "unknown";
  return {
    status,
    wired: input.configured,
    verifiedAt: parsed.verifiedAt,
    ...(!input.configured
      ? { detail: "not_wired" as const }
      : status === "degraded"
        ? { errorCategory: "backup" as const }
        : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Model                                                               */
/* ------------------------------------------------------------------ */

export interface ModelHealthFactInput {
  provider?: string | null;
  availability: ModelAvailability;
  reason?: ModelFailureReason | null;
  held: boolean;
  verifiedAt: number | null;
  now: number;
  freshMs?: number;
}

export interface ModelDiagnosticFact {
  status: HealthState;
  availability: ModelAvailability;
  reason?: ModelFailureReason;
  circuitOpen: boolean;
  errorCategory?: HealthErrorCategory;
}

export interface ModelStatusFact {
  status: HealthState;
  verifiedAt: string | null;
}

const isModelBlocked = (input: Pick<ModelHealthFactInput, "availability" | "held">): boolean =>
  input.availability === "blocked" || input.held;

const mapModelDiagnosticErrorCategory = (
  status: HealthState,
  availability: ModelAvailability,
  reason: ModelFailureReason | null | undefined,
): HealthErrorCategory | undefined => {
  if (status === "degraded") {
    if (reason === "daily_limit" || reason === "insufficient_balance") return "quota";
    if (reason === "rate_limited") return "rate_limit";
    if (reason === "auth_failed") return "auth";
    return "upstream_model";
  }
  if (status === "unknown" && availability === "unconfigured") return "config";
  return undefined;
};

/**
 * 详细诊断端点（healthDiagnostics）的模型健康投影。
 *
 * DEF-06：此处必须原样保留既有展示口径差异，禁止与 getSystemStatus 强行合并为单一规则：
 * - healthDiagnostics 将 provider === "mock" 或 (availability === "ready" && !held) 直接判为 "ok"，
 *   不校验 verifiedAt 是否在 24 小时新鲜度窗口内；
 * - getSystemStatus 对 mock 返回 { status: "unknown", verified_at: null }，且要求 verifiedAt 新鲜才返回 "ok"。
 * 待 DEF-06 完成产品口径确认前，仅共用基础事实与脱敏结构，不改变外部语义。
 */
export function evaluateModelDiagnosticFact(input: ModelHealthFactInput): ModelDiagnosticFact {
  const status: HealthState =
    input.provider === "mock" || (input.availability === "ready" && !input.held)
      ? "ok"
      : isModelBlocked(input)
        ? "degraded"
        : "unknown";
  const errorCategory = mapModelDiagnosticErrorCategory(status, input.availability, input.reason);
  return {
    status,
    availability: input.availability,
    ...(input.reason ? { reason: input.reason } : {}),
    circuitOpen: input.held,
    ...(errorCategory ? { errorCategory } : {}),
  };
}

/**
 * 设置页系统状态（getSystemStatus）的模型健康投影。
 *
 * DEF-06：此处必须原样保留既有展示口径差异：
 * - provider === "mock" 时返回 { status: "unknown", verifiedAt: null }（不将模拟模型展示为已验证可用）；
 * - 其余情况下仅在 availability === "ready" && !held && isTimestampFresh(verifiedAt) 时返回 "ok"，
 *   未验证或超过 24 小时窗口则返回 "unknown"，阻塞或熔断返回 "degraded"。
 */
export function evaluateModelStatusFact(input: ModelHealthFactInput): ModelStatusFact {
  if (input.provider === "mock") {
    return { status: "unknown", verifiedAt: null };
  }
  const verifiedAt = toVerifiedAtIso(input.verifiedAt);
  if (isModelBlocked(input)) {
    return { status: "degraded", verifiedAt };
  }
  if (
    input.availability === "ready" &&
    !input.held &&
    isTimestampFresh(input.verifiedAt, input.now, input.freshMs)
  ) {
    return { status: "ok", verifiedAt };
  }
  return { status: "unknown", verifiedAt };
}

/* ------------------------------------------------------------------ */
/* Machine                                                             */
/* ------------------------------------------------------------------ */

export interface MachineHealthNodeInput {
  enabled: boolean;
  status: string;
  lastHeartbeatAt: string | null;
}

export interface MachineNodeSummary {
  totalCount: number;
  enabledCount: number;
  onlineCount: number;
  freshOnlineCount: number;
  hasOfflineEnabled: boolean;
}

export interface MachineDiagnosticFact {
  status: HealthState;
  onlineCount: number;
  totalCount: number;
  errorCategory?: HealthErrorCategory;
}

export interface MachineStatusFact {
  status: HealthState;
  onlineCount: number;
  totalCount: number;
}

/** 聚合设备节点脱敏计数事实，不保留 node_id、hostname 或工作区路径。 */
export function summarizeMachineNodes(
  nodes: readonly MachineHealthNodeInput[],
  now: number,
  freshMs = HEALTH_FRESHNESS_WINDOW_MS,
): MachineNodeSummary {
  let enabledCount = 0;
  let onlineCount = 0;
  let freshOnlineCount = 0;
  let hasOfflineEnabled = false;

  for (const node of nodes) {
    const isOnline = node.status === "online";
    if (isOnline) onlineCount += 1;
    if (!node.enabled) continue;
    enabledCount += 1;
    if (!isOnline) {
      hasOfflineEnabled = true;
      continue;
    }
    const heartbeat = parseVerifiedTimestamp(node.lastHeartbeatAt);
    if (isTimestampFresh(heartbeat.ms, now, freshMs)) {
      freshOnlineCount += 1;
    }
  }

  return {
    totalCount: nodes.length,
    enabledCount,
    onlineCount,
    freshOnlineCount,
    hasOfflineEnabled,
  };
}

/**
 * 详细诊断端点（healthDiagnostics）的设备健康投影。
 * 保留既有口径：任一节点在线即 ok，无在线且存在启用节点则 degraded。
 */
export function evaluateMachineDiagnosticFact(
  nodes: readonly MachineHealthNodeInput[],
  now: number,
  freshMs = HEALTH_FRESHNESS_WINDOW_MS,
): MachineDiagnosticFact {
  const summary = summarizeMachineNodes(nodes, now, freshMs);
  const status: HealthState =
    summary.totalCount === 0
      ? "unknown"
      : summary.onlineCount > 0
        ? "ok"
        : summary.enabledCount > 0
          ? "degraded"
          : "unknown";
  return {
    status,
    onlineCount: summary.onlineCount,
    totalCount: summary.totalCount,
    ...(status === "degraded" ? { errorCategory: "machine" as const } : {}),
  };
}

/**
 * 设置页系统状态（getSystemStatus）的设备健康投影。
 * 保留既有口径：仅统计心跳新鲜的已启用在线设备，全部新鲜在线才判 ok。
 */
export function evaluateMachineStatusFact(
  nodes: readonly MachineHealthNodeInput[],
  now: number,
  freshMs = HEALTH_FRESHNESS_WINDOW_MS,
): MachineStatusFact {
  const summary = summarizeMachineNodes(nodes, now, freshMs);
  const status: HealthState =
    summary.enabledCount === 0
      ? "unknown"
      : summary.freshOnlineCount === summary.enabledCount
        ? "ok"
        : summary.hasOfflineEnabled
          ? "degraded"
          : "unknown";
  return {
    status,
    onlineCount: summary.freshOnlineCount,
    totalCount: summary.totalCount,
  };
}
