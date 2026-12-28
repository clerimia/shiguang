import { newId, toIso, type Moment } from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";
import { rebuildMomentFts, removeMomentFts } from "./repos/moment-index";
import { getMoment, hydrateMoments, type MomentRow } from "./repos/moment-reads";

export const MOMENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const PENDING_UPLOAD_TTL_MS = 24 * 60 * 60_000;
const MAX_GC_RETRY_BACKOFF_MS = 6 * 60 * 60_000;
const BASE_GC_RETRY_BACKOFF_MS = 60_000;

export interface MediaDeletePort {
  delete(key: string): Promise<void>;
}

export interface DeletedMomentItem {
  moment: Moment;
  deleted_at: string;
  purge_after: string;
}

export interface MomentGcResult {
  purgedMoments: number;
  queuedPendingUploads: number;
  deletedMedia: number;
  keptReferencedMedia: number;
  failedMedia: number;
}

type LifecycleMomentRow = MomentRow & { purge_after: number | null };

const sanitizeError = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, 240);
};

const retryDelayMs = (attempts: number): number =>
  Math.min(BASE_GC_RETRY_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_GC_RETRY_BACKOFF_MS);

const recordAudit = async (
  db: SqliteExecutor,
  entry: {
    momentId?: string | null;
    clientEventId?: string | null;
    r2Key?: string | null;
    action:
      | "deleted"
      | "restored"
      | "purged"
      | "media_deleted"
      | "media_kept_referenced"
      | "media_delete_failed";
    reason?: string;
    occurredAt: number;
    detail?: Record<string, unknown>;
  },
): Promise<void> => {
  await db.run(
    `INSERT INTO moment_deletion_audit
      (id, moment_id, client_event_id, r2_key, action, reason, occurred_at, detail_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    newId("maud"),
    entry.momentId ?? null,
    entry.clientEventId ?? null,
    entry.r2Key ?? null,
    entry.action,
    entry.reason ?? "",
    entry.occurredAt,
    JSON.stringify(entry.detail ?? {}),
  );
};

const queueMediaForGc = async (
  db: SqliteExecutor,
  r2Key: string,
  sourceMomentId: string | null,
  eligibleAt: number,
  now: number,
): Promise<void> => {
  await db.run(
    `INSERT INTO moment_media_gc
      (r2_key, source_moment_id, eligible_at, status, attempts, next_retry_at, last_error, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, NULL, NULL, ?, ?)
     ON CONFLICT(r2_key) DO UPDATE SET
       source_moment_id = COALESCE(excluded.source_moment_id, moment_media_gc.source_moment_id),
       eligible_at = CASE
         WHEN moment_media_gc.status IN ('pending', 'failed') THEN MAX(moment_media_gc.eligible_at, excluded.eligible_at)
         ELSE excluded.eligible_at
       END,
       status = CASE WHEN moment_media_gc.status = 'failed' THEN 'failed' ELSE 'pending' END,
       next_retry_at = CASE WHEN moment_media_gc.status = 'failed' THEN moment_media_gc.next_retry_at ELSE NULL END,
       updated_at = excluded.updated_at`,
    r2Key,
    sourceMomentId,
    eligibleAt,
    now,
    now,
  );
};

/** Register an uploaded moment media key as temporarily readable until attached or expired. */
export const registerPendingMomentUpload = async (
  db: SqliteExecutor,
  r2Key: string,
  now: number,
  ttlMs = PENDING_UPLOAD_TTL_MS,
): Promise<void> => {
  await db.run(
    `INSERT INTO moment_pending_uploads (r2_key, created_at, expires_at)
     VALUES (?, ?, ?)
     ON CONFLICT(r2_key) DO UPDATE SET expires_at = excluded.expires_at`,
    r2Key,
    now,
    now + ttlMs,
  );
};

/** Remove pending-upload leases once a moment transaction commits ownership of the keys. */
export const consumePendingMomentUploads = async (
  db: SqliteExecutor,
  r2Keys: readonly string[],
): Promise<void> => {
  const unique = [...new Set(r2Keys.filter(Boolean))];
  for (const key of unique) {
    await db.run(`DELETE FROM moment_pending_uploads WHERE r2_key = ?`, key);
    await db.run(
      `DELETE FROM moment_media_gc WHERE r2_key = ? AND status IN ('pending', 'failed')`,
      key,
    );
  }
};

/** Authorize GET /api/media/:key for moment media: active attachment OR unexpired pending upload only. */
export const isMomentMediaAccessible = async (
  db: SqliteExecutor,
  r2Key: string,
  now: number,
): Promise<boolean> => {
  const activeRef = await db.get<{ found: number }>(
    `SELECT 1 AS found
       FROM moment_attachments a
       JOIN moments m ON m.id = a.moment_id
      WHERE a.r2_key = ? AND m.deleted_at IS NULL
      LIMIT 1`,
    r2Key,
  );
  if (activeRef) return true;
  const pending = await db.get<{ found: number }>(
    `SELECT 1 AS found
       FROM moment_pending_uploads
      WHERE r2_key = ? AND expires_at > ?
      LIMIT 1`,
    r2Key,
    now,
  );
  return Boolean(pending);
};

/** True if any moment attachment (active or retained soft-deleted) or unexpired pending upload owns this key. */
export const isMomentMediaReferenced = async (
  db: SqliteExecutor,
  r2Key: string,
  now: number,
): Promise<boolean> => {
  const ref = await db.get<{ found: number }>(
    `SELECT 1 AS found FROM moment_attachments WHERE r2_key = ? LIMIT 1`,
    r2Key,
  );
  if (ref) return true;
  const pending = await db.get<{ found: number }>(
    `SELECT 1 AS found FROM moment_pending_uploads WHERE r2_key = ? AND expires_at > ? LIMIT 1`,
    r2Key,
    now,
  );
  return Boolean(pending);
};

/** Look up a previously deleted or purged client_event_id so offline retries never resurrect it. */
export const findTombstonedMomentByClientEventId = async (
  db: SqliteExecutor,
  clientEventId: string,
): Promise<{ id: string; purged: boolean } | null> => {
  const row = await db.get<{ id: string; deleted_at: number | null }>(
    `SELECT id, deleted_at FROM moments WHERE client_event_id = ?`,
    clientEventId,
  );
  if (row) {
    if (row.deleted_at !== null) return { id: row.id, purged: false };
    return null;
  }
  const purged = await db.get<{ moment_id: string | null }>(
    `SELECT moment_id FROM moment_deletion_audit
      WHERE client_event_id = ? AND action IN ('deleted', 'purged')
      ORDER BY occurred_at DESC
      LIMIT 1`,
    clientEventId,
  );
  if (purged?.moment_id) return { id: purged.moment_id, purged: true };
  return null;
};

/** Soft-delete a moment with a 30-day restore deadline, GC scheduling, and audit record. */
export const deleteMomentWithLifecycle = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<boolean> => {
  const row = await db.get<LifecycleMomentRow>(`SELECT * FROM moments WHERE id = ?`, id);
  if (!row || row.deleted_at !== null) return false;

  const purgeAfter = now + MOMENT_RETENTION_MS;
  const changed = await db.runCounted(
    `UPDATE moments SET deleted_at = ?, purge_after = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL`,
    now,
    purgeAfter,
    now,
    id,
  );
  if (changed === 0) return false;

  await removeMomentFts(db, id);

  const mediaRows = await db.all<{ r2_key: string }>(
    `SELECT DISTINCT r2_key FROM moment_attachments WHERE moment_id = ? AND r2_key IS NOT NULL`,
    id,
  );
  for (const mediaRow of mediaRows) {
    await queueMediaForGc(db, mediaRow.r2_key, id, purgeAfter, now);
  }

  await recordAudit(db, {
    momentId: id,
    clientEventId: row.client_event_id,
    action: "deleted",
    reason: "user_delete",
    occurredAt: now,
    detail: { purge_after: toIso(purgeAfter), media_count: mediaRows.length },
  });
  return true;
};

export type RestoreMomentResult =
  | { status: "not_found" }
  | { status: "expired"; deletedAt: number; purgeAfter: number }
  | { status: "restored"; moment: Moment; alreadyActive: boolean };

/** Restore a soft-deleted moment inside the 30-day window without creating duplicates or triggering AI. */
export const restoreMomentWithLifecycle = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<RestoreMomentResult> => {
  const row = await db.get<LifecycleMomentRow>(`SELECT * FROM moments WHERE id = ?`, id);
  if (!row) return { status: "not_found" };
  if (row.deleted_at === null) {
    const moment = await getMoment(db, id);
    if (!moment) return { status: "not_found" };
    return { status: "restored", moment, alreadyActive: true };
  }

  const purgeAfter = row.purge_after ?? row.deleted_at + MOMENT_RETENTION_MS;
  if (now >= purgeAfter) {
    return { status: "expired", deletedAt: row.deleted_at, purgeAfter };
  }

  const changed = await db.runCounted(
    `UPDATE moments SET deleted_at = NULL, purge_after = NULL, updated_at = ?
      WHERE id = ? AND deleted_at IS NOT NULL`,
    now,
    id,
  );
  if (changed === 0) return { status: "not_found" };

  await rebuildMomentFts(db, id);

  const mediaRows = await db.all<{ r2_key: string }>(
    `SELECT DISTINCT r2_key FROM moment_attachments WHERE moment_id = ? AND r2_key IS NOT NULL`,
    id,
  );
  for (const mediaRow of mediaRows) {
    await db.run(
      `DELETE FROM moment_media_gc WHERE r2_key = ? AND status IN ('pending', 'failed')`,
      mediaRow.r2_key,
    );
  }

  await recordAudit(db, {
    momentId: id,
    clientEventId: row.client_event_id,
    action: "restored",
    reason: "user_restore",
    occurredAt: now,
    detail: { media_count: mediaRows.length, thread_id: row.thread_id },
  });

  const restored = await getMoment(db, id);
  if (!restored) return { status: "not_found" };
  return { status: "restored", moment: restored, alreadyActive: false };
};

export const listDeletedMoments = async (
  db: SqliteExecutor,
  now: number,
  limit = 50,
): Promise<DeletedMomentItem[]> => {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const rows = await db.all<LifecycleMomentRow>(
    `SELECT * FROM moments
      WHERE deleted_at IS NOT NULL
        AND COALESCE(purge_after, deleted_at + ?) > ?
      ORDER BY deleted_at DESC, id DESC
      LIMIT ?`,
    MOMENT_RETENTION_MS,
    now,
    safeLimit,
  );
  const hydrated = await hydrateMoments(db, rows);
  return rows.map((row, index) => ({
    moment: hydrated[index]!,
    deleted_at: toIso(row.deleted_at!)!,
    purge_after: toIso(row.purge_after ?? row.deleted_at! + MOMENT_RETENTION_MS)!,
  }));
};

export const nextMomentGcAt = async (db: SqliteExecutor): Promise<number | null> => {
  const candidates: number[] = [];
  const purge = await db.get<{ at: number | null }>(
    `SELECT MIN(COALESCE(purge_after, deleted_at + ?)) AS at
       FROM moments WHERE deleted_at IS NOT NULL`,
    MOMENT_RETENTION_MS,
  );
  if (typeof purge?.at === "number") candidates.push(purge.at);

  const pending = await db.get<{ at: number | null }>(
    `SELECT MIN(expires_at) AS at FROM moment_pending_uploads`,
  );
  if (typeof pending?.at === "number") candidates.push(pending.at);

  const mediaGc = await db.get<{ at: number | null }>(
    `SELECT MIN(COALESCE(next_retry_at, eligible_at)) AS at
       FROM moment_media_gc WHERE status IN ('pending', 'failed')`,
  );
  if (typeof mediaGc?.at === "number") candidates.push(mediaGc.at);

  return candidates.length > 0 ? Math.min(...candidates) : null;
};

/**
 * Purge expired soft-deleted moments (>30 days), queue expired pending uploads,
 * and safely delete unreferenced R2 objects with retryable failure tracking and audit evidence.
 */
export const runMomentMediaGc = async (
  db: SqliteDatabase,
  media: MediaDeletePort,
  now: number,
  options: { batchSize?: number } = {},
): Promise<MomentGcResult> => {
  const batchSize = options.batchSize ?? 50;
  let purgedMoments = 0;
  let queuedPendingUploads = 0;
  let deletedMedia = 0;
  let keptReferencedMedia = 0;
  let failedMedia = 0;

  // Step 1: Atomically purge expired soft-deleted moments and queue their media keys.
  await db.transaction(async (tx) => {
    const expired = await tx.all<LifecycleMomentRow>(
      `SELECT * FROM moments
        WHERE deleted_at IS NOT NULL
          AND COALESCE(purge_after, deleted_at + ?) <= ?
        ORDER BY deleted_at ASC, id ASC
        LIMIT ?`,
      MOMENT_RETENTION_MS,
      now,
      batchSize,
    );
    for (const row of expired) {
      const mediaKeys = await tx.all<{ r2_key: string }>(
        `SELECT DISTINCT r2_key FROM moment_attachments WHERE moment_id = ? AND r2_key IS NOT NULL`,
        row.id,
      );
      for (const item of mediaKeys) {
        await queueMediaForGc(tx, item.r2_key, row.id, now, now);
      }
      await recordAudit(tx, {
        momentId: row.id,
        clientEventId: row.client_event_id,
        action: "purged",
        reason: "retention_expired",
        occurredAt: now,
        detail: {
          deleted_at: toIso(row.deleted_at!),
          purge_after: toIso(row.purge_after ?? row.deleted_at! + MOMENT_RETENTION_MS),
          media_count: mediaKeys.length,
        },
      });
      await tx.run(`DELETE FROM moment_tags WHERE moment_id = ?`, row.id);
      await tx.run(`DELETE FROM moment_attachments WHERE moment_id = ?`, row.id);
      await removeMomentFts(tx, row.id);
      await tx.run(`DELETE FROM moments WHERE id = ? AND deleted_at IS NOT NULL`, row.id);
      purgedMoments += 1;
    }

    // Step 2: Move expired unattached pending uploads into GC queue.
    const expiredUploads = await tx.all<{ r2_key: string }>(
      `SELECT r2_key FROM moment_pending_uploads WHERE expires_at <= ? LIMIT ?`,
      now,
      batchSize,
    );
    for (const upload of expiredUploads) {
      await tx.run(`DELETE FROM moment_pending_uploads WHERE r2_key = ?`, upload.r2_key);
      await queueMediaForGc(tx, upload.r2_key, null, now, now);
      queuedPendingUploads += 1;
    }
  });

  // Step 3: Process due media GC entries. Re-verify zero references inside a transaction before R2 delete.
  const dueKeys = await db.all<{
    r2_key: string;
    source_moment_id: string | null;
    attempts: number;
  }>(
    `SELECT r2_key, source_moment_id, attempts
       FROM moment_media_gc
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
        `SELECT status FROM moment_media_gc WHERE r2_key = ?`,
        item.r2_key,
      );
      if (!current || (current.status !== "pending" && current.status !== "failed")) {
        return "skip" as const;
      }
      if (await isMomentMediaReferenced(tx, item.r2_key, now)) {
        await tx.run(
          `UPDATE moment_media_gc
              SET status = 'kept_referenced', next_retry_at = NULL, last_error = NULL, updated_at = ?
            WHERE r2_key = ?`,
          now,
          item.r2_key,
        );
        await recordAudit(tx, {
          momentId: item.source_moment_id,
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
          `UPDATE moment_media_gc
              SET status = 'deleted', attempts = attempts + 1, next_retry_at = NULL, last_error = NULL, updated_at = ?
            WHERE r2_key = ?`,
          now,
          item.r2_key,
        );
        await recordAudit(tx, {
          momentId: item.source_moment_id,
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
          `UPDATE moment_media_gc
              SET status = 'failed', attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?
            WHERE r2_key = ?`,
          nextAttempts,
          nextRetryAt,
          message,
          now,
          item.r2_key,
        );
        await recordAudit(tx, {
          momentId: item.source_moment_id,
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

  return {
    purgedMoments,
    queuedPendingUploads,
    deletedMedia,
    keptReferencedMedia,
    failedMedia,
  };
};
