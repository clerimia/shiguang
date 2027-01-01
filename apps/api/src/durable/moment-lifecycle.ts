import {
  claimDueMomentMediaGc,
  listDueMomentMediaGc,
  markMomentMediaDeleted,
  markMomentMediaDeleteFailed,
  purgeExpiredMomentsAndUploads,
} from "../domains/moment/moment-lifecycle.repo";
import type { SqliteDatabase } from "./sqlite";

export {
  MOMENT_RETENTION_MS,
  PENDING_UPLOAD_TTL_MS,
  consumePendingMomentUploads,
  deleteMomentWithLifecycle,
  findTombstonedMomentByClientEventId,
  isMomentMediaAccessible,
  isMomentMediaReferenced,
  listDeletedMoments,
  nextMomentGcAt,
  registerPendingMomentUpload,
  restoreMomentWithLifecycle,
  type DeletedMomentItem,
  type RestoreMomentResult,
} from "../domains/moment/moment-lifecycle.repo";

export interface MediaDeletePort {
  delete(key: string): Promise<void>;
}

export interface MomentGcResult {
  purgedMoments: number;
  queuedPendingUploads: number;
  deletedMedia: number;
  keptReferencedMedia: number;
  failedMedia: number;
}

/**
 * 协调超期软删记录清除、待绑定上传入队及 R2 无引用对象删除（带指数退避重试与审计）。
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

  // 第一阶段：在同一事务内原子清除超期软删记录，并将过期未绑定租约转入 GC 队列。
  await db.transaction(async (tx) => {
    const purged = await purgeExpiredMomentsAndUploads(tx, now, batchSize);
    purgedMoments = purged.purgedMoments;
    queuedPendingUploads = purged.queuedPendingUploads;
  });

  // 第二阶段：逐项在事务内复核零引用后再调用外部 R2 删除，避免长事务占用与误删竞态。
  const dueKeys = await listDueMomentMediaGc(db, now, batchSize);
  for (const item of dueKeys) {
    const decision = await db.transaction((tx) => claimDueMomentMediaGc(tx, item, now));
    if (decision === "skip") continue;
    if (decision === "kept") {
      keptReferencedMedia += 1;
      continue;
    }

    try {
      await media.delete(item.r2_key);
      await db.transaction((tx) => markMomentMediaDeleted(tx, item, now));
      deletedMedia += 1;
    } catch (error) {
      await db.transaction((tx) => markMomentMediaDeleteFailed(tx, item, error, now));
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
