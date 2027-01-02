import type {
  CreateMomentRequest,
  CreateTagRequest,
  CreateThreadRequest,
  MomentCaptureRotateResponse,
  MomentCaptureSettings,
  Moment,
  MomentListQuery,
  MomentListResponse,
  MomentMediaUploadResponse,
  Tag,
  ThreadDetail,
  ThreadSummary,
  SuccessResponse,
  UpdateMomentRequest,
  UpdateTagRequest,
  UpdateThreadRequest,
} from "@shiguang/shared";
import { request, qs } from "@/lib/api";
export const momentsApi = {
  /* Moment Stream (拾光) */
  listMoments: (params: MomentListQuery) =>
    request<MomentListResponse>(`/api/moments${qs(params)}`),
  createMoment: (input: CreateMomentRequest) =>
    request<Moment>("/api/moments", { method: "POST", body: input }),
  getMoment: (id: string) => request<Moment>(`/api/moments/${encodeURIComponent(id)}`),
  updateMoment: (id: string, input: UpdateMomentRequest) =>
    request<Moment>(`/api/moments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: input,
    }),
  deleteMoment: (id: string) =>
    request<SuccessResponse>(`/api/moments/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listThreads: () => request<{ items: ThreadSummary[] }>("/api/moments/threads"),
  createThread: (input: CreateThreadRequest) =>
    request<ThreadSummary>("/api/moments/threads", { method: "POST", body: input }),
  threadDetail: (threadId: string) =>
    request<ThreadDetail>(`/api/moments/threads/${encodeURIComponent(threadId)}`),
  updateThread: (threadId: string, input: UpdateThreadRequest) =>
    request<ThreadSummary>(`/api/moments/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: input,
    }),
  deleteThread: (threadId: string) =>
    request<SuccessResponse>(`/api/moments/threads/${encodeURIComponent(threadId)}`, {
      method: "DELETE",
    }),
  listTags: () => request<{ items: Tag[] }>("/api/moments/tags"),
  createTag: (input: CreateTagRequest) =>
    request<Tag>("/api/moments/tags", { method: "POST", body: input }),
  updateTag: (tagId: string, input: UpdateTagRequest) =>
    request<Tag>(`/api/moments/tags/${encodeURIComponent(tagId)}`, {
      method: "PATCH",
      body: input,
    }),
  deleteTag: (tagId: string) =>
    request<SuccessResponse>(`/api/moments/tags/${encodeURIComponent(tagId)}`, {
      method: "DELETE",
    }),
  uploadMomentMedia: (file: File, options?: { duration_ms?: number }) => {
    const form = new FormData();
    form.append("file", file);
    if (options?.duration_ms !== undefined && options.duration_ms >= 0) {
      form.append("duration_ms", String(Math.round(options.duration_ms)));
    }
    return request<MomentMediaUploadResponse>("/api/moments/media", {
      method: "POST",
      body: form,
    });
  },
  momentCaptureSettings: () =>
    request<MomentCaptureSettings>("/api/settings/moment-capture", { cache: "no-store" }),
  rotateMomentCaptureToken: () =>
    request<MomentCaptureRotateResponse>("/api/settings/moment-capture/rotate", {
      method: "POST",
      cache: "no-store",
    }),
  disableMomentCapture: () =>
    request<MomentCaptureSettings>("/api/settings/moment-capture", {
      method: "DELETE",
      cache: "no-store",
    }),
};
