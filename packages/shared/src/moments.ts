import { z } from "zod";
import { clientEventIdSchema, idSchema, isoTimestampSchema } from "./primitives";

/* ------------------------------------------------------------------ */
/* Moment Stream (拾光 — pure recording, zero AI pollution)           */
/* ------------------------------------------------------------------ */

export const momentAttachmentKindSchema = z.enum(["image", "audio", "file", "link"]);
export type MomentAttachmentKind = z.infer<typeof momentAttachmentKindSchema>;

export const momentAttachmentSchema = z.object({
  id: idSchema,
  kind: momentAttachmentKindSchema,
  r2_key: z.string().nullable(),
  url: z.string().nullable(),
  filename: z.string().nullable(),
  mime_type: z.string().nullable(),
  size_bytes: z.number().int().nonnegative().nullable(),
  duration_ms: z.number().int().nonnegative().nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  title: z.string().nullable(),
  domain: z.string().nullable(),
});
export type MomentAttachment = z.infer<typeof momentAttachmentSchema>;

export const momentMediaAttachmentInputSchema = z.object({
  kind: z.enum(["image", "audio", "file"]),
  r2_key: z.string().min(1).max(512),
  filename: z.string().trim().min(1).max(255).optional(),
  mime_type: z.string().trim().min(1).max(128).optional(),
  size_bytes: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

export const momentLinkAttachmentInputSchema = z.object({
  kind: z.literal("link"),
  url: z.string().url().max(2048),
  title: z.string().trim().max(200).optional(),
});

export const momentAttachmentInputSchema = z.union([
  momentMediaAttachmentInputSchema,
  momentLinkAttachmentInputSchema,
]);
export type MomentAttachmentInput = z.infer<typeof momentAttachmentInputSchema>;

export const momentMediaUploadResponseSchema = z.object({
  kind: z.enum(["image", "audio", "file"]),
  r2_key: z.string().min(1),
  url: z.string().min(1),
  filename: z.string().nullable(),
  mime_type: z.string().min(1),
  size_bytes: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative().nullable(),
});
export type MomentMediaUploadResponse = z.infer<typeof momentMediaUploadResponseSchema>;

export const tagSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(40),
  color_token: z.string().nullable(),
  count: z.number().int().nonnegative().optional(),
  created_at: isoTimestampSchema,
});
export type Tag = z.infer<typeof tagSchema>;

export const createTagSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color_token: z.string().trim().max(40).nullable().optional(),
});
export type CreateTagRequest = z.infer<typeof createTagSchema>;

export const updateTagSchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  color_token: z.string().trim().max(40).nullable().optional(),
});
export type UpdateTagRequest = z.infer<typeof updateTagSchema>;

export const threadSummarySchema = z.object({
  id: idSchema,
  title: z.string().min(1).max(80),
  moment_count: z.number().int().nonnegative(),
  latest_happened_at: isoTimestampSchema.nullable(),
  latest_preview: z.string(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type ThreadSummary = z.infer<typeof threadSummarySchema>;

export const createThreadSchema = z.object({
  title: z.string().trim().min(1).max(80),
});
export type CreateThreadRequest = z.infer<typeof createThreadSchema>;

export const updateThreadSchema = z.object({
  title: z.string().trim().min(1).max(80),
});
export type UpdateThreadRequest = z.infer<typeof updateThreadSchema>;

export const momentSchema = z.object({
  id: idSchema,
  content: z.string(),
  thread_id: idSchema.nullable(),
  thread_title: z.string().nullable(),
  thread_moment_count: z.number().int().nonnegative(),
  attachments: z.array(momentAttachmentSchema),
  tags: z.array(z.string()),
  pinned: z.boolean(),
  happened_at: isoTimestampSchema,
  client_event_id: z.string().nullable().optional(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Moment = z.infer<typeof momentSchema>;

export const threadDetailSchema = z.object({
  thread: threadSummarySchema,
  items: z.array(momentSchema),
});
export type ThreadDetail = z.infer<typeof threadDetailSchema>;

export const createMomentSchema = z
  .object({
    content: z.string().trim().max(20_000).optional(),
    attachments: z.array(momentAttachmentInputSchema).max(20).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    happened_at: isoTimestampSchema.optional(),
    pinned: z.boolean().optional(),
    thread_id: idSchema.optional(),
    thread_title: z.string().trim().min(1).max(80).optional(),
    client_event_id: clientEventIdSchema.optional(),
  })
  .refine((v) => Boolean(v.content?.trim()) || Boolean(v.attachments && v.attachments.length > 0), {
    message: "content or attachments is required",
  });
export type CreateMomentRequest = z.infer<typeof createMomentSchema>;

export const updateMomentSchema = z.object({
  content: z.string().max(20_000).optional(),
  happened_at: isoTimestampSchema.optional(),
  pinned: z.boolean().optional(),
  thread_id: idSchema.nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  attachments: z.array(momentAttachmentInputSchema).max(20).optional(),
});
export type UpdateMomentRequest = z.infer<typeof updateMomentSchema>;

export const momentListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  tag: z.string().trim().max(40).optional(),
  thread_id: idSchema.optional(),
  pinned: z.preprocess(
    (v) => (v === "true" ? true : v === "false" ? false : v === "" ? undefined : v),
    z.boolean().optional(),
  ),
  kind: momentAttachmentKindSchema.optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type MomentListQuery = z.infer<typeof momentListQuerySchema>;

export const momentListResponseSchema = z.object({
  items: z.array(momentSchema),
  next_cursor: z.string().nullable(),
});
export type MomentListResponse = z.infer<typeof momentListResponseSchema>;

export const momentCaptureRequestSchema = z
  .object({
    content: z.string().trim().max(20_000).optional(),
    url: z.string().url().max(2048).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    thread_title: z.string().trim().min(1).max(80).optional(),
    happened_at: isoTimestampSchema.optional(),
    pinned: z.boolean().optional(),
    client_event_id: clientEventIdSchema.optional(),
  })
  .refine((v) => Boolean(v.content?.trim() || v.url), {
    message: "content or url is required",
  });
export type MomentCaptureRequest = z.infer<typeof momentCaptureRequestSchema>;

export const momentCaptureSettingsSchema = z.object({
  enabled: z.boolean(),
  token_preview: z.string().nullable(),
  updated_at: isoTimestampSchema.nullable(),
  endpoint_path: z.literal("/api/moments/capture"),
});
export type MomentCaptureSettings = z.infer<typeof momentCaptureSettingsSchema>;

export const momentCaptureRotateResponseSchema = z.object({
  token: z.string().min(16),
  settings: momentCaptureSettingsSchema,
});
export type MomentCaptureRotateResponse = z.infer<typeof momentCaptureRotateResponseSchema>;
