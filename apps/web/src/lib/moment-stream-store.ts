// 拾光离线队列、投影、Share Target 与草稿快照的统一门面入口。
// 各子职责已拆分至 ./moment-stream/*，此处保留原有导出与单例实例兼容既有调用方。
import { createMomentStreamStore } from "./moment-stream/offline-sync";

export {
  createInMemoryOfflineStorage,
  normalizeLegacyPendingMoment,
  type PendingMoment,
  type PendingMomentStorage,
} from "./moment-stream/offline-db";
export {
  filterAndProjectOfflineEntries,
  mergeTimelineEntries,
  offlineToEntry,
  type OfflineFilterOptions,
  type PendingMomentEntry,
} from "./moment-stream/offline-projection";
export {
  clearPreservedDrafts,
  preserveUnsentDrafts,
  readPreservedDrafts,
  type PreservedDraftSnapshot,
} from "./moment-stream/preserved-drafts";
export {
  createInMemoryShareTargetStorage,
  type SharedTargetPayload,
  type ShareTargetStorage,
} from "./moment-stream/share-target";
export {
  createMomentStreamStore,
  isLikelyNetworkError,
  toCreateMomentRequest,
  uploadMomentAttachment,
  type MomentDraftInput,
  type MomentSendFn,
  type MomentStreamStore,
  type MomentStreamStoreOptions,
  type UploadedMomentAttachment,
} from "./moment-stream/offline-sync";

export const momentStreamStore = createMomentStreamStore();

export const subscribeOfflineCaptures = momentStreamStore.subscribe;
export const listOfflineCaptures = momentStreamStore.listPending;
export const enqueueOfflineCapture = momentStreamStore.enqueuePending;
export const removeOfflineCapture = momentStreamStore.removePending;
export const flushOfflineCaptures = momentStreamStore.flush;
export const captureMoment = momentStreamStore.capture;
export const consumeSharedPayload = momentStreamStore.consumeSharedPayload;
