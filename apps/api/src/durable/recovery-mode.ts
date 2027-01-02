import { z } from "zod";
import type { Env } from "../env";
import { ApiError } from "../lib/errors";
import { resolveDataKeyring } from "../lib/secrets";
import { collectReferencedMediaKeys } from "../services/backup";
import { verifyBackupSnapshotDecryptable } from "../services/key-rotation";
import { deleteArtifactWithLifecycle } from "./artifact-gc";
import { revokeArtifactShareForDeletedArtifact } from "./artifact-shares";
import { deleteMomentWithLifecycle } from "./moment-lifecycle";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

type RecoveryChannel = "web" | "feishu";

// 对账只需读取既有回执、确认送达或隔离，端口不提供重新发送能力。
export interface RecoveryModePorts {
  getConfigRow(db: SqliteExecutor, key: string): Promise<{ value_json: string } | null>;
  setConfig(
    db: SqliteExecutor,
    key: string,
    valueJson: string,
    encrypted: boolean,
    now: number,
  ): Promise<void>;
  updateApprovalPart(tx: SqliteExecutor, id: string, status: "expired"): Promise<void>;
  updateBrowserHandoffPart(tx: SqliteExecutor, id: string, status: "expired"): Promise<void>;
  markOutboxSent(tx: SqliteExecutor, ids: string[]): Promise<void>;
  getOutboundDelivery(
    tx: SqliteExecutor,
    channel: RecoveryChannel,
    id: string,
  ): Promise<{
    delivery_status: string;
    target_id: string | null;
    attempt_count: number;
    supports_dedupe: boolean;
    dedupe_key: string | null;
    external_message_id: string | null;
  } | null>;
  upsertOutboundDeliveryState(
    tx: SqliteExecutor,
    input: {
      channel: RecoveryChannel;
      outboxId: string;
      targetId: string | null;
      deliveryStatus: "delivered" | "unknown_outcome";
      attemptCount: number;
      nextRetryAt: null;
      supportsDedupe: boolean;
      dedupeKey: string | null;
      externalMessageId: string | null;
      lastErrorCode: "RECOVERY_QUARANTINE" | null;
      reconciledAt: number;
    },
    now: number,
  ): Promise<unknown>;
}

const STATE_KEY = "recovery_state";
const id = z.string().trim().min(1).max(200);
const ids = z.array(id).max(1000).default([]);
export const recoveryEvidenceSchema = z
  .object({
    deleted_moment_ids: ids,
    deleted_artifact_ids: ids,
    revoked_artifact_ids: ids,
    completed_external_ops: z
      .array(
        z
          .object({
            outbox_id: id,
            channel: z.enum(["web", "feishu"]),
          })
          .strict(),
      )
      .max(1000)
      .default([]),
    unknown_outcome_ops: z
      .array(z.object({ outbox_id: id }).strict())
      .max(1000)
      .default([]),
    audit_reference: id,
  })
  .strict();
type RecoveryEvidence = z.input<typeof recoveryEvidenceSchema>;

const summarySchema = z.object({
  reconciliation_id: z.string(),
  reapplied_deleted_moments: z.number(),
  reapplied_deleted_artifacts: z.number(),
  reapplied_revoked_shares: z.number(),
  quarantined_pending_approvals: z.number(),
  settled_completed_external_ops: z.number(),
  quarantined_unknown_outcomes: z.number(),
  verified_r2_objects: z.number(),
  missing_r2_objects: z.number(),
});
const stateSchema = z.object({
  frozen: z.boolean(),
  reason: z.string(),
  reconciliation: summarySchema.nullable(),
  auditReference: z.string().optional(),
  verifiedAt: z.number().optional(),
  epoch: z.number().int().nonnegative().optional(),
});
type State = z.infer<typeof stateSchema>;

export const isEnvRecoveryMode = (env: Env): boolean => env.RECOVERY_MODE === "true";
export const isEnvMaintenanceMode = (env: Env): boolean => env.MAINTENANCE_MODE === "true";

const readState = async (ports: RecoveryModePorts, db: SqliteExecutor): Promise<State | null> => {
  const row = await ports.getConfigRow(db, STATE_KEY);
  return row ? stateSchema.parse(JSON.parse(row.value_json)) : null;
};

const writeState = (ports: RecoveryModePorts, db: SqliteExecutor, state: State, now: number) =>
  ports.setConfig(db, STATE_KEY, JSON.stringify(state), false, now);

export const getRecoveryStatus = async (ports: RecoveryModePorts, env: Env, db: SqliteExecutor) => {
  const state = await readState(ports, db);
  const external = isEnvRecoveryMode(env);
  const mode =
    external || state?.frozen ? "recovery" : isEnvMaintenanceMode(env) ? "maintenance" : "normal";
  return {
    mode,
    external,
    frozen: mode !== "normal",
    reconciliation: state?.reconciliation ?? null,
  } as const;
};

export const getRecoveryEpoch = async (
  ports: RecoveryModePorts,
  db: SqliteExecutor,
): Promise<number> => {
  const state = await readState(ports, db);
  return state?.epoch ?? 0;
};

export const freezeRecoveryMode = async (
  ports: RecoveryModePorts,
  env: Env,
  db: SqliteExecutor,
  reason: string,
  now: number,
) => {
  // A cold start with the external gate resets any proof carried by a restored snapshot.
  // Advance the persisted monotonic epoch so pre-freeze requests cannot commit even after unfreeze.
  // Keep the sticky freeze when the environment flag is later removed.
  const previous = await readState(ports, db);
  const epoch = (previous?.epoch ?? 0) + 1;
  await writeState(ports, db, { frozen: true, reason, reconciliation: null, epoch }, now);
  return getRecoveryStatus(ports, env, db);
};

export const operatingModeError = () =>
  new ApiError(503, "RECOVERY_MODE", "系统处于维护或恢复冻结状态");

async function applyEvidence(
  ports: RecoveryModePorts,
  db: SqliteExecutor,
  evidence: z.output<typeof recoveryEvidenceSchema>,
  now: number,
) {
  let deletedMoments = 0;
  let deletedArtifacts = 0;
  for (const id of new Set(evidence.deleted_moment_ids)) {
    if (await deleteMomentWithLifecycle(db, id, now)) deletedMoments++;
  }
  for (const id of new Set(evidence.deleted_artifact_ids)) {
    if (await deleteArtifactWithLifecycle(db, id, now)) deletedArtifacts++;
  }
  // Require new publication approval for every binding restored from the snapshot.
  const bindings = await db.all<{ artifact_id: string }>("SELECT artifact_id FROM artifact_shares");
  for (const { artifact_id } of bindings)
    await revokeArtifactShareForDeletedArtifact(db, artifact_id, now);
  const revoked = new Set([
    ...evidence.revoked_artifact_ids,
    ...bindings.map((binding) => binding.artifact_id),
  ]);
  const pending = await db.all<{ id: string }>("SELECT id FROM approvals WHERE status = 'pending'");
  const approvals = await db.runCounted(
    "UPDATE approvals SET status = 'expired', resolved_at = ? WHERE status = 'pending'",
    now,
  );
  for (const row of pending) await ports.updateApprovalPart(db, row.id, "expired");
  const handoffs = await db.all<{
    key: string;
    value_json: string;
  }>(`SELECT key, value_json FROM app_config
    WHERE key GLOB 'browser_handoff:*' AND (json_extract(value_json, '$.status') IN ('waiting', 'resume_pending')
    OR json_extract(value_json, '$.resume_pending') = 1)`);
  for (const row of handoffs) {
    const record = JSON.parse(row.value_json) as { id: string };
    await ports.setConfig(
      db,
      row.key,
      JSON.stringify({
        ...record,
        status: "expired",
        resume_pending: false,
        can_view: false,
        can_release: false,
        resolved_at: now,
      }),
      false,
      now,
    );
    await ports.updateBrowserHandoffPart(db, record.id, "expired");
  }
  await db.run("UPDATE task_triggers SET enabled = 0, updated_at = ? WHERE enabled = 1", now);
  await db.run(
    "UPDATE tasks SET schedule_status = 'paused', next_run_at = NULL, updated_at = ? WHERE schedule_status = 'active'",
    now,
  );
  await db.run(
    "UPDATE task_runs SET status = 'cancelled' WHERE session_kind != 'channel_root' AND status IN ('queued', 'running', 'waiting')",
  );
  await db.run(
    "UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE status IN ('queued', 'running', 'waiting') AND id NOT IN (SELECT task_id FROM task_runs WHERE session_kind = 'channel_root')",
    now,
  );

  const outcomes = new Map(
    evidence.completed_external_ops.map((row) => [row.outbox_id, row.channel]),
  );
  const unknown = new Set(evidence.unknown_outcome_ops.map((row) => row.outbox_id));
  for (const id of unknown) {
    if (outcomes.has(id)) throw new ApiError(409, "RECOVERY_EVIDENCE_CONFLICT", "外发核验结果冲突");
  }
  const outbox = await db.all<{ id: string; channel: RecoveryChannel }>(
    `SELECT id, CASE WHEN target_channel = 'chat:feishu' THEN 'feishu' ELSE 'web' END AS channel
       FROM outbox WHERE dispatch_status = 'pending'`,
  );
  let completed = 0;
  let quarantined = 0;
  for (const row of outbox) {
    const prior = await ports.getOutboundDelivery(db, row.channel, row.id);
    const confirmed = outcomes.get(row.id);
    if (confirmed && confirmed !== row.channel) {
      throw new ApiError(409, "RECOVERY_EVIDENCE_CONFLICT", "外发核验渠道不匹配");
    }
    const delivered =
      confirmed !== undefined || (prior?.delivery_status === "delivered" && !unknown.has(row.id));
    await ports.upsertOutboundDeliveryState(
      db,
      {
        channel: row.channel,
        outboxId: row.id,
        targetId: prior?.target_id ?? null,
        deliveryStatus: delivered ? "delivered" : "unknown_outcome",
        attemptCount: prior?.attempt_count ?? 0,
        nextRetryAt: null,
        supportsDedupe: prior?.supports_dedupe ?? false,
        dedupeKey: prior?.dedupe_key ?? null,
        externalMessageId: prior?.external_message_id ?? null,
        lastErrorCode: delivered ? null : "RECOVERY_QUARANTINE",
        reconciledAt: now,
      },
      now,
    );
    if (delivered) {
      await ports.markOutboxSent(db, [row.id]);
      completed++;
    } else {
      quarantined++;
    }
  }
  return {
    reapplied_deleted_moments: deletedMoments,
    reapplied_deleted_artifacts: deletedArtifacts,
    reapplied_revoked_shares: revoked.size,
    quarantined_pending_approvals: approvals,
    settled_completed_external_ops: completed,
    quarantined_unknown_outcomes: quarantined,
  };
}

async function readRecoveryMediaKeys(db: SqliteExecutor): Promise<string[]> {
  try {
    return await collectReferencedMediaKeys(db);
  } catch (error) {
    if (error instanceof ApiError && error.code === "INVALID_MEDIA_REFERENCE") {
      // 恢复核验阶段返回独立脱敏错误码，不暴露对象标识、名称、原始引用或内容，便于区分失败阶段。
      throw new ApiError(409, "RECOVERY_MEDIA_REFERENCE_INVALID", "恢复媒体引用解析失败，保持冻结");
    }
    throw error;
  }
}

async function checkMedia(db: SqliteExecutor, media: R2Bucket) {
  const keys = await readRecoveryMediaKeys(db);
  let missing = 0;
  for (const key of keys) {
    if (!(await media.head(key))) missing++;
  }
  return { verified_r2_objects: keys.length - missing, missing_r2_objects: missing };
}

async function checkKeys(db: SqliteExecutor, env: Env) {
  const config = await db.all<{ key: string; value_json: string }>(
    "SELECT key, value_json FROM app_config WHERE encrypted = 1",
  );
  const mcp_servers = await db.all<{ id: string; auth_header_enc: string }>(
    "SELECT id, auth_header_enc FROM mcp_servers WHERE auth_header_enc IS NOT NULL",
  );
  const machine_nodes = await db.all<{ id: string; token_enc: string }>(
    "SELECT id, token_enc FROM machine_nodes WHERE token_enc IS NOT NULL",
  );
  const app_config = Object.fromEntries(config.map(({ key, value_json }) => [key, value_json]));
  const { ok } = await verifyBackupSnapshotDecryptable(
    { app_config, mcp_servers, machine_nodes },
    resolveDataKeyring(env).keys,
  );
  if (!ok) throw new ApiError(409, "RECOVERY_KEY_MISMATCH", "恢复密钥不匹配，保持冻结");
}

export const reconcileRecoverySnapshot = async (
  ports: RecoveryModePorts,
  db: SqliteDatabase,
  env: Env,
  evidence: RecoveryEvidence,
  now: number,
) => {
  const state = await readState(ports, db);
  if (!state?.frozen) throw new ApiError(409, "RECOVERY_NOT_FROZEN", "请先启用恢复冻结");
  await writeState(ports, db, { ...state, reconciliation: null }, now);
  const input = recoveryEvidenceSchema.parse(evidence);
  await checkKeys(db, env);
  // 在应用审计变更前先校验媒体引用可解析性，避免引用损坏时产生半途状态变更且保持 reconciliation 为空。
  await db.transaction((tx) => readRecoveryMediaKeys(tx));
  const changes = await db.transaction((tx) => applyEvidence(ports, tx, input, now));
  const objects = await checkMedia(db, env.MEDIA);
  const reconciliation = { ...changes, ...objects, reconciliation_id: crypto.randomUUID() };
  await writeState(
    ports,
    db,
    { ...state, reconciliation, auditReference: input.audit_reference },
    now,
  );
  return reconciliation;
};

export const unfreezeRecoveryMode = async (
  ports: RecoveryModePorts,
  env: Env,
  db: SqliteExecutor,
  input: { confirm_verified: boolean; reconciliation_id: string },
  now: number,
) => {
  if (isEnvRecoveryMode(env) || isEnvMaintenanceMode(env)) {
    throw new ApiError(
      409,
      "RECOVERY_ENV_ACTIVE",
      "请先移除外部 RECOVERY_MODE 和 MAINTENANCE_MODE 开关",
    );
  }
  const state = await readState(ports, db);
  if (
    !state?.frozen ||
    !input.confirm_verified ||
    !state.reconciliation ||
    state.reconciliation.reconciliation_id !== input.reconciliation_id
  ) {
    throw new ApiError(409, "RECOVERY_VERIFICATION_REQUIRED", "请确认当前恢复对账结果");
  }
  await checkKeys(db, env);
  if (
    state.reconciliation.missing_r2_objects ||
    (await checkMedia(db, env.MEDIA)).missing_r2_objects
  ) {
    throw new ApiError(409, "RECOVERY_R2_MISSING", "R2 对象缺失，恢复保持冻结");
  }
  const epoch = (state.epoch ?? 0) + 1;
  await writeState(ports, db, { ...state, frozen: false, verifiedAt: now, epoch }, now);
  return getRecoveryStatus(ports, env, db);
};
