import { toIso, type ArtifactDetail } from "@shiguang/shared";
import { getArtifactDetail } from "./repos/artifacts";
import {
  recordArtifactAudit,
  revokeArtifactShareForDeletedArtifact,
  type ArtifactAuditAction,
} from "./artifact-shares";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

export { recordArtifactAudit, type ArtifactAuditAction };

export const ARTIFACT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_GC_RETRY_BACKOFF_MS = 6 * 60 * 60_000;
const BASE_GC_RETRY_BACKOFF_MS = 60_000;

export interface ArtifactMediaDeletePort {
  delete(key: string): Promise<void>;
}

export interface ArtifactGcResult {
  purgedArtifacts: number;
  deletedMedia: number;
  keptReferencedMedia: number;
  failedMedia: number;
}

const sanitizeError = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, 240);
};

const retryDelayMs = (attempts: number): number =>
  Math.min(BASE_GC_RETRY_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_GC_RETRY_BACKOFF_MS);

const queueArtifactMediaForGc = async (
  db: SqliteExecutor,
  r2Key: string,
  sourceArtifactId: string,
  eligibleAt: number,
  now: number,
): Promise<void> => {
  await db.run(
    `INSERT INTO artifact_media_gc
      (r2_key, source_artifact_id, eligible_at, status, attempts, next_retry_at, last_error, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, NULL, NULL, ?, ?)
     ON CONFLICT(r2_key) DO UPDATE SET
       source_artifact_id = COALESCE(excluded.source_artifact_id, artifact_media_gc.source_artifact_id),
       eligible_at = CASE
         WHEN artifact_media_gc.status IN ('pending', 'failed') THEN MAX(artifact_media_gc.eligible_at, excluded.eligible_at)
         ELSE excluded.eligible_at
       END,
       status = CASE WHEN artifact_media_gc.status = 'failed' THEN 'failed' ELSE 'pending' END,
       next_retry_at = CASE WHEN artifact_media_gc.status = 'failed' THEN artifact_media_gc.next_retry_at ELSE NULL END,
       updated_at = excluded.updated_at`,
    r2Key,
    sourceArtifactId,
    eligibleAt,
    now,
    now,
  );
};

export const enqueueArtifactMediaForGc = async (
  db: SqliteExecutor,
  artifactId: string,
  eligibleAt: number,
  now: number,
): Promise<number> => {
  const mediaRows = await db.all<{ r2_key: string }>(
    `SELECT DISTINCT r2_key FROM artifact_revisions WHERE artifact_id = ? AND r2_key IS NOT NULL`,
    artifactId,
  );
  for (const item of mediaRows) {
    await queueArtifactMediaForGc(db, item.r2_key, artifactId, eligibleAt, now);
  }
  return mediaRows.length;
};

interface LifecycleArtifactRow {
  id: string;
  deleted_at: number | null;
  purge_after: number | null;
  share_epoch: number;
}

/** Soft-delete an artifact, synchronously revoking any active public share and scheduling 30-day GC. */
export const deleteArtifactWithLifecycle = async (
  db: SqliteExecutor,
  artifactId: string,
  now: number,
): Promise<boolean> => {
  const row = await db.get<LifecycleArtifactRow>(
    `SELECT id, deleted_at, purge_after, share_epoch FROM artifacts WHERE id = ?`,
    artifactId,
  );
  if (!row || row.deleted_at !== null) return false;

  const purgeAfter = now + ARTIFACT_RETENTION_MS;
  const changed = await db.runCounted(
    `UPDATE artifacts SET deleted_at = ?, purge_after = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL`,
    now,
    purgeAfter,
    now,
    artifactId,
  );
  if (changed === 0) return false;

  await revokeArtifactShareForDeletedArtifact(db, artifactId, now);

  const mediaCount = await enqueueArtifactMediaForGc(db, artifactId, purgeAfter, now);

  await recordArtifactAudit(db, {
    artifactId,
    shareEpoch: row.share_epoch + 1,
    action: "artifact_deleted",
    reason: "user_delete",
    occurredAt: now,
    detail: { purge_after: toIso(purgeAfter), media_count: mediaCount },
  });
  return true;
};

export type RestoreArtifactResult =
  | { status: "not_found" }
  | { status: "expired"; deletedAt: number; purgeAfter: number }
  | { status: "restored"; artifact: ArtifactDetail; alreadyActive: boolean };

/** Restore a soft-deleted private artifact inside 30 days WITHOUT restoring any public share. */
export const restoreArtifactWithLifecycle = async (
  db: SqliteExecutor,
  artifactId: string,
  now: number,
): Promise<RestoreArtifactResult> => {
  const row = await db.get<LifecycleArtifactRow>(
    `SELECT id, deleted_at, purge_after, share_epoch FROM artifacts WHERE id = ?`,
    artifactId,
  );
  if (!row) return { status: "not_found" };
  if (row.deleted_at === null) {
    const detail = await getArtifactDetail(db, artifactId);
    if (!detail) return { status: "not_found" };
    return { status: "restored", artifact: detail, alreadyActive: true };
  }

  const purgeAfter = row.purge_after ?? row.deleted_at + ARTIFACT_RETENTION_MS;
  if (now >= purgeAfter) {
    return { status: "expired", deletedAt: row.deleted_at, purgeAfter };
  }

  const changed = await db.runCounted(
    `UPDATE artifacts SET deleted_at = NULL, purge_after = NULL, updated_at = ?
      WHERE id = ? AND deleted_at IS NOT NULL`,
    now,
    artifactId,
  );
  if (changed === 0) return { status: "not_found" };

  // Never restore artifact_shares or reset share_epoch on restore.
  const mediaRows = await db.all<{ r2_key: string }>(
    `SELECT DISTINCT r2_key FROM artifact_revisions WHERE artifact_id = ? AND r2_key IS NOT NULL`,
    artifactId,
  );
  for (const item of mediaRows) {
    await db.run(
      `DELETE FROM artifact_media_gc WHERE r2_key = ? AND status IN ('pending', 'failed')`,
      item.r2_key,
    );
  }

  await recordArtifactAudit(db, {
    artifactId,
    shareEpoch: row.share_epoch,
    action: "artifact_restored",
    reason: "user_restore",
    occurredAt: now,
    detail: { media_count: mediaRows.length, share_restored: false },
  });

  const detail = await getArtifactDetail(db, artifactId);
  if (!detail) return { status: "not_found" };
  return { status: "restored", artifact: detail, alreadyActive: false };
};

export const nextArtifactGcAt = async (db: SqliteExecutor): Promise<number | null> => {
  const candidates: number[] = [];
  const purge = await db.get<{ at: number | null }>(
    `SELECT MIN(COALESCE(purge_after, deleted_at + ?)) AS at
       FROM artifacts WHERE deleted_at IS NOT NULL`,
    ARTIFACT_RETENTION_MS,
  );
  if (typeof purge?.at === "number") candidates.push(purge.at);

  const mediaGc = await db.get<{ at: number | null }>(
    `SELECT MIN(COALESCE(next_retry_at, eligible_at)) AS at
       FROM artifact_media_gc WHERE status IN ('pending', 'failed')`,
  );
  if (typeof mediaGc?.at === "number") candidates.push(mediaGc.at);

  return candidates.length > 0 ? Math.min(...candidates) : null;
};

/**
 * Batch-purge expired soft-deleted artifacts (>30 days) and safely reclaim unreferenced
 * `artifacts/` R2 objects with exponential retry backoff and durable audit trail.
 */
export const runArtifactMediaGc = async (
  db: SqliteDatabase,
  media: ArtifactMediaDeletePort,
  now: number,
  options: { batchSize?: number } = {},
): Promise<ArtifactGcResult> => {
  const batchSize = options.batchSize ?? 50;
  let purgedArtifacts = 0;
  let deletedMedia = 0;
  let keptReferencedMedia = 0;
  let failedMedia = 0;

  await db.transaction(async (tx) => {
    const expired = await tx.all<LifecycleArtifactRow>(
      `SELECT id, deleted_at, purge_after, share_epoch FROM artifacts
        WHERE deleted_at IS NOT NULL
          AND COALESCE(purge_after, deleted_at + ?) <= ?
        ORDER BY deleted_at ASC, id ASC
        LIMIT ?`,
      ARTIFACT_RETENTION_MS,
      now,
      batchSize,
    );
    for (const row of expired) {
      const mediaKeys = await tx.all<{ r2_key: string }>(
        `SELECT DISTINCT r2_key FROM artifact_revisions WHERE artifact_id = ? AND r2_key IS NOT NULL`,
        row.id,
      );
      for (const item of mediaKeys) {
        await queueArtifactMediaForGc(tx, item.r2_key, row.id, now, now);
      }
      await recordArtifactAudit(tx, {
        artifactId: row.id,
        shareEpoch: row.share_epoch,
        action: "artifact_purged",
        reason: "retention_expired",
        occurredAt: now,
        detail: {
          deleted_at: toIso(row.deleted_at!),
          purge_after: toIso(row.purge_after ?? row.deleted_at! + ARTIFACT_RETENTION_MS),
          media_count: mediaKeys.length,
        },
      });
      await tx.run(`DELETE FROM artifact_shares WHERE artifact_id = ?`, row.id);
      await tx.run(`DELETE FROM artifact_revisions WHERE artifact_id = ?`, row.id);
      await tx.run(`DELETE FROM artifacts WHERE id = ? AND deleted_at IS NOT NULL`, row.id);
      purgedArtifacts += 1;
    }
  });

  const dueKeys = await db.all<{
    r2_key: string;
    source_artifact_id: string | null;
    attempts: number;
  }>(
    `SELECT r2_key, source_artifact_id, attempts
       FROM artifact_media_gc
      WHERE status IN ('pending', 'failed')
        AND eligible_at <= ?
        AND (next_retry_at IS NULL OR next_retry_at <= ?)
      ORDER BY eligible_at ASC, r2_key ASC
      LIMIT ?`,
    now,
    now,
    batchSize,
  );

  for (const item of dueKeys) {
    const decision = await db.transaction(async (tx) => {
      const current = await tx.get<{ status: string }>(
        `SELECT status FROM artifact_media_gc WHERE r2_key = ?`,
        item.r2_key,
      );
      if (!current || (current.status !== "pending" && current.status !== "failed")) {
        return "skip" as const;
      }
      const ref = await tx.get<{ found: number }>(
        `SELECT 1 AS found FROM artifact_revisions WHERE r2_key = ? LIMIT 1`,
        item.r2_key,
      );
      if (ref) {
        await tx.run(
          `UPDATE artifact_media_gc
              SET status = 'kept_referenced', next_retry_at = NULL, last_error = NULL, updated_at = ?
            WHERE r2_key = ?`,
          now,
          item.r2_key,
        );
        await recordArtifactAudit(tx, {
          artifactId: item.source_artifact_id,
          r2Key: item.r2_key,
          action: "media_kept_referenced",
          reason: "still_referenced",
          occurredAt: now,
        });
        return "kept" as const;
      }
      return "delete" as const;
    });

    if (decision === "skip") continue;
    if (decision === "kept") {
      keptReferencedMedia += 1;
      continue;
    }

    try {
      await media.delete(item.r2_key);
      await db.transaction(async (tx) => {
        await tx.run(
          `UPDATE artifact_media_gc
              SET status = 'deleted', attempts = attempts + 1, next_retry_at = NULL, last_error = NULL, updated_at = ?
            WHERE r2_key = ?`,
          now,
          item.r2_key,
        );
        await recordArtifactAudit(tx, {
          artifactId: item.source_artifact_id,
          r2Key: item.r2_key,
          action: "media_deleted",
          reason: "unreferenced_after_retention",
          occurredAt: now,
        });
      });
      deletedMedia += 1;
    } catch (error) {
      const nextAttempts = item.attempts + 1;
      const nextRetryAt = now + retryDelayMs(nextAttempts);
      const message = sanitizeError(error);
      await db.transaction(async (tx) => {
        await tx.run(
          `UPDATE artifact_media_gc
              SET status = 'failed', attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?
            WHERE r2_key = ?`,
          nextAttempts,
          nextRetryAt,
          message,
          now,
          item.r2_key,
        );
        await recordArtifactAudit(tx, {
          artifactId: item.source_artifact_id,
          r2Key: item.r2_key,
          action: "media_delete_failed",
          reason: "r2_delete_error",
          occurredAt: now,
          detail: { attempts: nextAttempts, next_retry_at: toIso(nextRetryAt), error: message },
        });
      });
      failedMedia += 1;
    }
  }

  return { purgedArtifacts, deletedMedia, keptReferencedMedia, failedMedia };
};
