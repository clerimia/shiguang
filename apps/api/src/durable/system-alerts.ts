import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

export interface SystemAlertSettingsPort {
  getSetting(db: SqliteExecutor, key: string): Promise<string | null>;
  setSetting(
    db: SqliteExecutor,
    key: string,
    value: string | number | boolean,
    now: number,
  ): Promise<void>;
}

export const SYSTEM_ALERTS_STATE_KEY = "system_alerts_state";
export const BACKUP_STALE_MS = 24 * 3600_000;
export const DEFAULT_ALERT_GRACE_MS = 5 * 60_000;
export const MACHINE_OFFLINE_ALERT_GRACE_MS = 15 * 60_000;

export type SystemAlertKey =
  "backup_stale" | "model_credentials_invalid" | `machine_offline_blocking:${string}`;

export interface SystemAlertInput {
  now: number;
  backup: {
    configured: boolean;
    latestVerifiedAtMs: number | null;
  };
  model: {
    availability: "ready" | "unconfigured" | "unverified" | "blocked";
    reason?: string | null;
  };
  blockedMachines: Array<{
    nodeId: string;
    online: boolean;
    lastSeenAtMs: number | null;
    blockingTaskCount: number;
  }>;
  graceMs?: number;
  machineOfflineGraceMs?: number;
}

export interface SystemAlertNotice {
  key: SystemAlertKey;
  correlationId: string;
  text: string;
}

interface AlertEntry {
  firstSeenAt: number;
  notifiedAt: number | null;
  episodeId: string;
}

type AlertStateMap = Record<string, AlertEntry>;

const REPAIR_MODEL_REASONS = new Set(["auth_failed", "invalid_model", "insufficient_balance"]);

const parseState = (raw: string | null): AlertStateMap => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as AlertStateMap;
  } catch {
    return {};
  }
};

export interface EvaluatedAlert {
  key: SystemAlertKey;
  graceMs: number;
  observedSince?: number;
  text: string;
}

export function detectSystemAlerts(input: SystemAlertInput): EvaluatedAlert[] {
  const alerts: EvaluatedAlert[] = [];
  const graceMs = input.graceMs ?? DEFAULT_ALERT_GRACE_MS;
  const machineGraceMs = input.machineOfflineGraceMs ?? MACHINE_OFFLINE_ALERT_GRACE_MS;

  if (
    input.backup.configured &&
    (input.backup.latestVerifiedAtMs === null ||
      input.now - input.backup.latestVerifiedAtMs > BACKUP_STALE_MS)
  ) {
    alerts.push({
      key: "backup_stale",
      graceMs,
      text: "最近验证成功的备份已超过 24 小时目标，请前往「设置 → 其它 → 系统状态」检查备份状态。",
    });
  }

  if (
    input.model.availability === "blocked" &&
    input.model.reason &&
    REPAIR_MODEL_REASONS.has(input.model.reason)
  ) {
    alerts.push({
      key: "model_credentials_invalid",
      graceMs,
      text: "当前模型凭据或可用性校验失败，自动任务已暂停，请前往「设置 → 模型」检查配置。",
    });
  }

  for (const machine of input.blockedMachines) {
    if (machine.online || machine.blockingTaskCount <= 0) continue;
    alerts.push({
      key: `machine_offline_blocking:${machine.nodeId}`,
      graceMs: machineGraceMs,
      ...(machine.lastSeenAtMs !== null ? { observedSince: machine.lastSeenAtMs } : {}),
      text: "有已绑定设备长期离线并阻塞待办任务，请前往「设置 → 其它 → 系统状态」或设备列表检查。",
    });
  }

  return alerts;
}

export async function evaluateAndNotifySystemAlerts(
  db: SqliteDatabase,
  input: SystemAlertInput,
  notify: (notice: SystemAlertNotice) => Promise<void>,
  settings: SystemAlertSettingsPort,
): Promise<SystemAlertNotice[]> {
  const detected = detectSystemAlerts(input);
  const activeMap = new Map(detected.map((item) => [item.key, item]));

  const notices = await db.transaction(async (tx) => {
    const prev = parseState(await settings.getSetting(tx, SYSTEM_ALERTS_STATE_KEY));
    const next: AlertStateMap = {};
    const toSend: SystemAlertNotice[] = [];

    for (const [key, alert] of activeMap) {
      const existing = prev[key];
      const firstSeenAt =
        existing?.firstSeenAt ??
        (alert.observedSince !== undefined && alert.observedSince <= input.now
          ? alert.observedSince
          : input.now);
      const episodeId = existing?.episodeId ?? `${key}:${firstSeenAt}`;
      const elapsed = input.now - firstSeenAt;

      if (existing?.notifiedAt != null) {
        next[key] = existing;
        continue;
      }

      if (elapsed >= alert.graceMs) {
        next[key] = { firstSeenAt, notifiedAt: input.now, episodeId };
        toSend.push({
          key,
          correlationId: `alert:${episodeId}`,
          text: alert.text,
        });
      } else {
        next[key] = { firstSeenAt, notifiedAt: null, episodeId };
      }
    }

    await settings.setSetting(tx, SYSTEM_ALERTS_STATE_KEY, JSON.stringify(next), input.now);
    return toSend;
  });

  for (const notice of notices) {
    await notify(notice);
  }
  return notices;
}
