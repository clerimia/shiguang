import type {
  CreateMomentRequest,
  MomentAttachment,
  MomentMediaUploadResponse,
} from "@shiguang/shared";
import { api } from "./api";
import { attachmentToInput, compressImageIfNeeded, isImageFile } from "./stream-helpers";
import {
  enqueueOfflineCapture,
  isLikelyNetworkError,
  toCreateMomentRequest,
  type PendingMoment,
} from "./stream-offline";

export type UploadedMomentAttachment = MomentAttachment & MomentMediaUploadResponse;

export const uploadMomentAttachment = async (
  raw: File,
  durationMs?: number,
): Promise<UploadedMomentAttachment> => {
  const file = isImageFile(raw) ? await compressImageIfNeeded(raw) : raw;
  const result = await api.uploadMomentMedia(
    file,
    durationMs === undefined ? undefined : { duration_ms: durationMs },
  );
  return {
    ...result,
    id: crypto.randomUUID(),
    filename: result.filename ?? file.name,
    width: null,
    height: null,
    title: null,
    domain: null,
  };
};

type MomentDraft = Omit<PendingMoment, "created_at" | "client_event_id" | "error"> & {
  uploads: UploadedMomentAttachment[];
};

// Freeze capture identity and time before the first request, including a lost response.
export const captureMoment = async (
  { uploads, links, ...draft }: MomentDraft,
  send: (input: CreateMomentRequest) => Promise<unknown>,
): Promise<"saved" | "queued"> => {
  const pending: PendingMoment = {
    ...draft,
    content: draft.content.trim(),
    thread_title: draft.thread_id ? undefined : draft.thread_title?.trim(),
    links: links.map(({ url, title }) => ({ url, title })),
    created_at: new Date().toISOString(),
    client_event_id: crypto.randomUUID(),
  };
  const request = toCreateMomentRequest(pending);
  if (uploads.length) {
    // The local queue does not own uploaded media. Never replay only part of a Moment.
    request.attachments = [...uploads.map(attachmentToInput), ...(request.attachments ?? [])];
    await send(request);
    return "saved";
  }
  if (typeof navigator === "undefined" || navigator.onLine !== false) {
    try {
      await send(request);
      return "saved";
    } catch (error) {
      if (!isLikelyNetworkError(error)) throw error;
    }
  }
  await enqueueOfflineCapture(pending);
  return "queued";
};
