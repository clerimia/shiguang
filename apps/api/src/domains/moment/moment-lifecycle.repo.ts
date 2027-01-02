import { newId, toIso, type Moment } from "@shiguang/shared";
import { rebuildMomentFts, removeMomentFts } from "../../durable/repos/moment-index";
import { getMoment, hydrateMoments, type MomentRow } from "../../durable/repos/moment-reads";
import type { SqliteExecutor } from "../../durable/sqlite";

export const MOMENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const PENDING_UPLOAD_TTL_MS = 24 * 60 * 60_000;
const MAX_GC_RETRY_BACKOFF_MS = 6 * 60 * 60_000;
const BASE_GC_RETRY_BACKOFF_MS = 60_000;

export interface DeletedMomentItem {
  moment: Moment;
  deleted_at: string;
  purge_after: string;
}

export interface DueMomentMediaGcItem {
  r2_key: string;
  source_moment_id: string | null;
  attempts: number;
}

export interface PurgeExpiredMomentsResult {
  purgedMoments: number;
  queuedPendingUploads: number;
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

/** 登记已上传但尚未落库绑定的 Moment 媒体租约，供编辑器预览并在过期后回收。 */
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

/** Moment 提交接管媒体引用后，清除对应的待绑定租约与待回收记录。 */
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

/** 仅允许访问未删除 Moment 的附件或尚未过期的待绑定上传。 */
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

/** 任意 Moment 附件（含保留期内的软删记录）或未过期租约仍持有引用时返回 true。 */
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

/** 查询已软删或已清除的 client_event_id 墓碑，防止离线重试把旧记录复活。 */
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

/** 软删 Moment 并写入 30 天保留截止时间、媒体回收队列与审计记录。 */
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

/** 在 30 天保留期内原位恢复软删 Moment，不产生副本也不触发 AI。 */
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

/** 原子清除超期软删记录，并将超期未绑定的待上传媒体移入回收队列。 */
export const purgeExpiredMomentsAndUploads = async (
  tx: SqliteExecutor,
  now: number,
  batchSize: number,
): Promise<PurgeExpiredMomentsResult> => {
  let purgedMoments = 0;
  let queuedPendingUploads = 0;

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

  return { purgedMoments, queuedPendingUploads };
};

export const listDueMomentMediaGc = async (
  db: SqliteExecutor,
  now: number,
  batchSize: number,
): Promise<DueMomentMediaGcItem[]> =>
  db.all<DueMomentMediaGcItem>(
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

/** 在删除 R2 对象前的事务内二次确认无引用，避免误删仍被共享或已恢复的附件。 */
export const claimDueMomentMediaGc = async (
  tx: SqliteExecutor,
  item: DueMomentMediaGcItem,
  now: number,
): Promise<"skip" | "kept" | "delete"> => {
  const current = await tx.get<{ status: string }>(
    `SELECT status FROM moment_media_gc WHERE r2_key = ?`,
    item.r2_key,
  );
  if (!current || (current.status !== "pending" && current.status !== "failed")) {
    return "skip";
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
    return "kept";
  }
  return "delete";
};

export const markMomentMediaDeleted = async (
  tx: SqliteExecutor,
  item: DueMomentMediaGcItem,
  now: number,
): Promise<void> => {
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
};

export const markMomentMediaDeleteFailed = async (
  tx: SqliteExecutor,
  item: DueMomentMediaGcItem,
  error: unknown,
  now: number,
): Promise<void> => {
  const nextAttempts = item.attempts + 1;
  const nextRetryAt = now + retryDelayMs(nextAttempts);
  const message = sanitizeError(error);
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
};
