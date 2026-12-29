import { z } from "zod";
import {
  machineNodeStatusSchema,
  machineRiskLevelSchema,
  machineRoleSchema,
  machineTrustModeSchema,
  type MachineRole,
  type MachineTrustMode,
} from "./machine";
export { machineRoleSchema, machineTrustModeSchema, type MachineRole, type MachineTrustMode };

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export const idSchema = z.string().min(1).max(128);
export const isoTimestampSchema = z.string().min(1);
export const nonEmptyTextSchema = z.string().trim().min(1).max(20_000);
export const clientEventIdSchema = z.string().min(8).max(128);
export const dateKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
export type DateKey = z.infer<typeof dateKeySchema>;

export const timeOfDaySchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "expected HH:mm");
export type TimeOfDay = z.infer<typeof timeOfDaySchema>;

/** Transport channel attached to the single continuous Chat context. */
export const channelSchema = z.enum(["web", "feishu"]);
export type Channel = z.infer<typeof channelSchema>;

/**
 * Execution session kind inside pi-durable.
 * `channel_root` maps to a per-Channel root Conversation (`web`, `feishu`, ...);
 * `task` maps to an isolated child Conversation for a TaskRun;
 * `dreaming` forks from the root session for offline memory consolidation.
 */
export const sessionKindSchema = z.enum(["channel_root", "task", "dreaming"]);
export type SessionKind = z.infer<typeof sessionKindSchema>;

/** Effort budget tier for background Task Workers. */
export const taskEffortSchema = z.enum(["low", "medium", "high"]);
export type TaskEffort = z.infer<typeof taskEffortSchema>;

/** Strategy for delivering updates to a running background Task. */
export const taskUpdateStrategySchema = z.enum(["steer", "enqueue"]);
export type TaskUpdateStrategy = z.infer<typeof taskUpdateStrategySchema>;

/** Overlap policy when a trigger fires while a previous Run is still active. */
export const overlapPolicySchema = z.enum(["skip", "cancel_previous", "allow"]);
export type OverlapPolicy = z.infer<typeof overlapPolicySchema>;

/** Trigger scheduling kind for unified Task triggers. */
export const triggerKindSchema = z.enum(["once", "cron"]);
export type TriggerKind = z.infer<typeof triggerKindSchema>;

/** Delivery result of a run: did the run talk to the user, or stay silent. */
export const runOutcomeSchema = z.enum(["sent", "silent", "deferred", "failed"]);
export type RunOutcome = z.infer<typeof runOutcomeSchema>;

/** Quality of the work a run produced. Orthogonal to `runOutcome`. */
export const productionKindSchema = z.enum(["success", "partial", "degraded", "failed"]);
export type ProductionKind = z.infer<typeof productionKindSchema>;

/** What triggered a run. */
export const triggerTypeSchema = z.enum([
  "user_message",
  "moment_handoff",
  "background_task",
  "routine_schedule",
  "follow_up_timer",
  "dreaming",
  "system",
]);
export type TriggerType = z.infer<typeof triggerTypeSchema>;

/** Where a run came from within its trigger type. */
export const triggerSourceSchema = z.string().min(1).max(120);
export type TriggerSource = z.infer<typeof triggerSourceSchema>;

/** Unified Task lifecycle states (5 conceptual groups: scheduled/queued, running, waiting, done, failed/cancelled). */
export const taskStatusSchema = z.enum([
  "scheduled",
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const taskRunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
  "cancelled",
  "skipped",
]);
export type TaskRunStatus = z.infer<typeof taskRunStatusSchema>;

export const taskKindSchema = z.enum(["one_off", "routine"]);
export type TaskKind = z.infer<typeof taskKindSchema>;

export const scheduleStatusSchema = z.enum(["active", "paused", "ended"]);
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;

export const approvalStatusSchema = z.enum(["pending", "approved", "rejected", "expired"]);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const riskLevelSchema = machineRiskLevelSchema;
export type RiskLevel = z.infer<typeof riskLevelSchema>;

export const briefingPeriodSchema = z.enum(["morning", "evening"]);
export type BriefingPeriod = z.infer<typeof briefingPeriodSchema>;

export const fontScaleSchema = z.enum(["normal", "large"]);
export type FontScale = z.infer<typeof fontScaleSchema>;

export const artifactTypeSchema = z.enum(["document", "code", "data", "file", "web"]);
export type ArtifactType = z.infer<typeof artifactTypeSchema>;

export const artifactCategorySchema = z.enum(["web", "document", "data", "image", "file"]);
export type ArtifactCategory = z.infer<typeof artifactCategorySchema>;

/** Classify only after the stored MIME type has been verified. */
export function artifactCategory(type: ArtifactType, mimeType: string): ArtifactCategory {
  if (type === "code") return "file";
  if (type !== "file") return type;
  return /^image\/(png|jpeg|webp|gif)$/i.test(mimeType) ? "image" : "file";
}

export const onboardingStatusSchema = z.enum(["pending", "completed", "skipped"]);
export type OnboardingStatus = z.infer<typeof onboardingStatusSchema>;

export const welcomeDecisionSchema = z.enum(["claimed", "suppressed"]);
export type WelcomeDecision = z.infer<typeof welcomeDecisionSchema>;

// The server still checks preset membership or ownership of an uploaded image.
const avatarIdSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^(?![a-z][\w+.-]*:|\/\/)/i);
export const avatarSelectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("preset"), id: avatarIdSchema.max(128) }),
  z.strictObject({ kind: z.literal("upload"), id: avatarIdSchema.max(2048) }),
]);
export type AvatarSelection = z.infer<typeof avatarSelectionSchema>;

const memoryContentSchema = z.string().max(200_000);
export const initialProfileSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("initialize"),
    expected_version: z.int().positive(),
    content_md: memoryContentSchema,
  }),
  z.strictObject({ mode: z.literal("preserve") }),
]);
export type InitialProfile = z.infer<typeof initialProfileSchema>;

export const successResponseSchema = z.object({ ok: z.literal(true) });
export type SuccessResponse = z.infer<typeof successResponseSchema>;

/* ------------------------------------------------------------------ */
/* Bot, single-user owner profile & auth                               */
/* ------------------------------------------------------------------ */

export const botSchema = z.strictObject({
  name: z.string().max(40),
  avatar_url: z.string().nullable(),
  briefing_time: timeOfDaySchema,
  evening_briefing_time: timeOfDaySchema.default("21:00"),
  timezone: z.string().min(1).max(64).default("Asia/Shanghai"),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Bot = z.infer<typeof botSchema>;

export const botUpdateSchema = z.strictObject({
  name: z.string().trim().min(1).max(40).optional(),
  avatar_url: z.string().max(2048).nullable().optional(),
  briefing_time: timeOfDaySchema.optional(),
  evening_briefing_time: timeOfDaySchema.optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});
export type BotUpdate = z.infer<typeof botUpdateSchema>;

export const ownerProfileSchema = z.object({
  display_name: z.string().trim().min(1).max(40),
  font_scale: fontScaleSchema,
  updated_at: isoTimestampSchema,
});
export type OwnerProfile = z.infer<typeof ownerProfileSchema>;

export const ownerPreferencesUpdateSchema = z
  .object({
    display_name: z.string().trim().min(1).max(40).optional(),
    font_scale: fontScaleSchema.optional(),
  })
  .strict();
export type OwnerPreferencesUpdate = z.infer<typeof ownerPreferencesUpdateSchema>;

export const authConfigSchema = z.object({
  auth_mode: z.literal("passcode"),
  configured: z.boolean(),
  has_session_cookie: z.boolean().optional(),
});
export type AuthConfig = z.infer<typeof authConfigSchema>;

export const loginSchema = z.object({
  passcode: z.string().min(1).max(256),
});
export type LoginRequest = z.infer<typeof loginSchema>;

export const loginResponseSchema = z.object({
  ok: z.literal(true),
  needs_onboarding: z.boolean(),
});
export type LoginResponse = z.infer<typeof loginResponseSchema>;

export const onboardingCompleteSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("skip") }),
  z.strictObject({
    action: z.literal("complete"),
    user_display_name: ownerProfileSchema.shape.display_name,
    bot_name: z.string().trim().min(1).max(40),
    avatar: avatarSelectionSchema,
    profile: initialProfileSchema,
  }),
]);
export type OnboardingCompleteRequest = z.infer<typeof onboardingCompleteSchema>;

export const bootstrapSchema = z
  .object({
    owner: ownerProfileSchema,
    bot: botSchema,
    needs_onboarding: z.boolean(),
    onboarding_status: onboardingStatusSchema,
    welcome_decision: welcomeDecisionSchema.nullable().optional(),
    server_time: isoTimestampSchema,
  })
  .refine((value) => value.needs_onboarding === (value.onboarding_status === "pending"), {
    path: ["needs_onboarding"],
    message: "needs_onboarding must match onboarding_status",
  });
export type Bootstrap = z.infer<typeof bootstrapSchema>;

/* ------------------------------------------------------------------ */
/* Moment Stream (拾光 — pure recording, zero AI pollution)                   */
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

/* ------------------------------------------------------------------ */
/* Artifacts (显式原子交付产出物)                                      */
/* ------------------------------------------------------------------ */

export const artifactVersionSchema = z.int().positive();

export const artifactSummarySchema = z.object({
  id: idSchema,
  title: z.string().min(1).max(200),
  type: artifactTypeSchema,
  mime_type: z.string().min(1).max(128),
  language: z.string().max(40).nullable(),
  current_version: artifactVersionSchema,
  size_bytes: z.number().int().nonnegative(),
  summary: z.string(),
  task_id: idSchema.nullable(),
  run_id: idSchema.nullable(),
  source_machine_id: idSchema.nullable().optional(),
  source_machine_path: z.string().nullable(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type ArtifactSummary = z.infer<typeof artifactSummarySchema>;

export const artifactRefSchema = z.strictObject({
  artifact_id: idSchema,
  version: artifactVersionSchema,
});
export type ArtifactRef = z.infer<typeof artifactRefSchema>;

export const artifactRefsSchema = z.array(artifactRefSchema).superRefine((refs, ctx) => {
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.artifact_id}:${ref.version}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", message: "duplicate artifact reference" });
      return;
    }
    seen.add(key);
  }
});

// A send has a bounded input. A run can publish more versions than it received.
const inputArtifactRefsSchema = artifactRefsSchema.max(20);

const revisionFields = z.object({
  id: idSchema,
  artifact_id: idSchema,
  version: artifactVersionSchema,
  title: artifactSummarySchema.shape.title,
  type: artifactTypeSchema,
  language: artifactSummarySchema.shape.language,
  summary: z.string(),
  base_version: artifactVersionSchema.nullable(),
  mime_type: z.string().min(1).max(128),
  r2_key: z.string().nullable(),
  download_url: z.string().nullable(),
  size_bytes: z.number().int().nonnegative(),
  sha256: z.string().nullable(),
  change_note: z.string(),
  task_id: idSchema.nullable(),
  run_id: idSchema.nullable(),
  source_machine_id: idSchema.nullable(),
  source_machine_path: z.string().nullable(),
  created_at: isoTimestampSchema,
});

export const artifactRevisionSummarySchema = revisionFields.refine(
  ({ version, base_version }) =>
    version === 1 ? base_version === null : base_version !== null && base_version < version,
  { path: ["base_version"], message: "a revision must be based on an earlier version" },
);
export type ArtifactRevisionSummary = z.infer<typeof artifactRevisionSummarySchema>;

export const artifactRevisionSchema = artifactRevisionSummarySchema.safeExtend({
  content_text: z.string().nullable(),
});
export type ArtifactRevision = z.infer<typeof artifactRevisionSchema>;

export const artifactDetailSchema = z.object({
  artifact: artifactSummarySchema,
  current_revision: artifactRevisionSchema,
  revisions: z.array(artifactRevisionSummarySchema),
});
export type ArtifactDetail = z.infer<typeof artifactDetailSchema>;

export const artifactListQuerySchema = z
  .strictObject({
    type: artifactTypeSchema.optional(),
    category: artifactCategorySchema.optional(),
    task_id: idSchema.optional(),
    q: z.string().trim().max(200).optional(),
    cursor: isoTimestampSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .refine(({ type, category }) => type === undefined || category === undefined, {
    message: "type and category are mutually exclusive",
  });
export type ArtifactListQuery = z.infer<typeof artifactListQuerySchema>;

export const artifactListResponseSchema = z.object({
  items: z.array(artifactSummarySchema),
  next_cursor: isoTimestampSchema.nullable(),
});
export type ArtifactListResponse = z.infer<typeof artifactListResponseSchema>;

export const publishArtifactInputSchema = z
  .strictObject({
    artifact_id: idSchema.optional(),
    base_version: artifactVersionSchema.optional(),
    expected_current_version: artifactVersionSchema.optional(),
    title: z.string().trim().min(1).max(200),
    type: artifactTypeSchema,
    mime_type: z.string().trim().min(1).max(128).optional(),
    language: z.string().trim().max(40).nullable().optional(),
    summary: z.string().trim().max(1000).optional(),
    content_text: z.string().max(1_000_000).optional(),
    source_machine_id: idSchema.optional(),
    source_machine_path: z.string().trim().min(1).max(1024).optional(),
    change_note: z.string().trim().max(500).optional(),
  })
  .refine((v) => (v.content_text !== undefined) !== (v.source_machine_path !== undefined), {
    message: "provide exactly one of content_text and source_machine_path",
  })
  .refine(
    (v) =>
      v.artifact_id === undefined
        ? v.base_version === undefined && v.expected_current_version === undefined
        : v.base_version !== undefined &&
          v.expected_current_version !== undefined &&
          v.base_version <= v.expected_current_version,
    { message: "revisions require artifact_id, base_version and expected_current_version" },
  )
  .refine(
    (v) =>
      v.type === "file" ||
      v.content_text === undefined ||
      new TextEncoder().encode(v.content_text).byteLength <= 1024 * 1024,
    { path: ["content_text"], message: "text exceeds 1 MiB in UTF-8" },
  );
export type PublishArtifactInput = z.infer<typeof publishArtifactInputSchema>;

export const artifactShareBindingIdSchema = z.string().trim().min(1).max(200);
export const artifactShareBindingSchema = z.strictObject({
  version: artifactVersionSchema,
  binding_id: artifactShareBindingIdSchema,
  updated_at: isoTimestampSchema,
});
export type ArtifactShareBinding = z.infer<typeof artifactShareBindingSchema>;

export const artifactShareStateSchema = z.strictObject({
  share_epoch: z.int().nonnegative(),
  share: artifactShareBindingSchema.nullable(),
});
export type ArtifactShareState = z.infer<typeof artifactShareStateSchema>;

export const createArtifactShareSchema = z.strictObject({
  version: artifactVersionSchema,
  expected_share_epoch: artifactShareStateSchema.shape.share_epoch,
});
export type CreateArtifactShareRequest = z.infer<typeof createArtifactShareSchema>;

// The owner receives the link exactly once. GET and PUT only return the binding.
export const createArtifactShareResponseSchema = artifactShareStateSchema.extend({
  share: artifactShareBindingSchema,
  url: z.string().regex(/^\/share\/[A-Za-z0-9_-]{43}$/),
});
export type CreateArtifactShareResponse = z.infer<typeof createArtifactShareResponseSchema>;

export const updateArtifactShareSchema = artifactShareBindingSchema.omit({ updated_at: true });
export type UpdateArtifactShareRequest = z.infer<typeof updateArtifactShareSchema>;

export const revokeArtifactShareResponseSchema = artifactShareStateSchema.extend({
  ok: z.literal(true),
  share: z.null(),
});
export type RevokeArtifactShareResponse = z.infer<typeof revokeArtifactShareResponseSchema>;

/* ------------------------------------------------------------------ */
/* Message parts                                                       */
/* ------------------------------------------------------------------ */

export const editableFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(["text", "textarea", "datetime"]),
  value: z.string(),
});
export type EditableField = z.infer<typeof editableFieldSchema>;

export const textPartSchema = z.strictObject({
  type: z.literal("text"),
  text: z.string(),
  source_moment_ids: z.array(idSchema).optional(),
  source_artifact_refs: artifactRefsSchema.optional(),
});
export type TextPart = z.infer<typeof textPartSchema>;

export const taskStatusPartSchema = z.strictObject({
  type: z.literal("task_status"),
  task_id: idSchema,
  run_id: idSchema.optional(),
  title: z.string(),
  status: taskStatusSchema,
  summary: z.string(),
  artifact_ref: artifactRefSchema.optional(),
});
export type TaskStatusPart = z.infer<typeof taskStatusPartSchema>;

export const artifactPartSchema = z.object({
  type: z.literal("artifact"),
  artifact_id: idSchema,
  title: z.string(),
  artifact_type: artifactTypeSchema,
  version: artifactVersionSchema,
  summary: z.string().optional(),
  mime_type: z.string().optional(),
  size_bytes: z.number().int().nonnegative().optional(),
  task_id: idSchema.nullable().optional(),
});
export type ArtifactPart = z.infer<typeof artifactPartSchema>;

export const approvalRequestPartSchema = z.object({
  type: z.literal("approval_request"),
  approval_id: idSchema,
  task_id: idSchema.nullable().optional(),
  run_id: idSchema.nullable().optional(),
  tool_name: z.string(),
  action_summary: z.string(),
  risk_level: riskLevelSchema.default("high"),
  status: approvalStatusSchema,
  expires_at: isoTimestampSchema,
  payload: z.record(z.string(), z.unknown()).optional(),
  editable_fields: z.array(editableFieldSchema).default([]),
});
export type ApprovalRequestPart = z.infer<typeof approvalRequestPartSchema>;

export const briefingPayloadSchema = z.object({
  date: z.string(),
  period: briefingPeriodSchema.optional(),
  highlights: z.array(z.string()),
  pending_reminders: z.array(z.object({ title: z.string(), suggested_prompt: z.string() })),
});
export type BriefingPayload = z.infer<typeof briefingPayloadSchema>;

export const briefingPartSchema = briefingPayloadSchema.extend({
  type: z.literal("briefing"),
});
export type BriefingPart = z.infer<typeof briefingPartSchema>;

export const memoryUpdatePartSchema = z.object({
  type: z.literal("memory_update"),
  paths: z.array(z.string()),
});
export type MemoryUpdatePart = z.infer<typeof memoryUpdatePartSchema>;

export const questionPartSchema = z.object({
  type: z.literal("question"),
  text: z.string(),
  options: z.array(z.string()).optional(),
  task_id: idSchema.nullable().optional(),
  run_id: idSchema.nullable().optional(),
});
export type QuestionPart = z.infer<typeof questionPartSchema>;

export const browserHandoffStatusSchema = z.enum(["waiting", "released", "cancelled", "expired"]);
export type BrowserHandoffStatus = z.infer<typeof browserHandoffStatusSchema>;

/** Fixed metadata only: never carries frames, URLs, credentials, or keystrokes. */
export const browserHandoffPartSchema = z
  .object({
    type: z.literal("browser_handoff"),
    handoff_id: idSchema,
    node_id: z.string().min(1),
    node_name: z.string().min(1),
    space_id: z.union([z.literal(1), z.literal(2)]).default(1),
    task_id: idSchema.nullable().optional(),
    run_id: idSchema.nullable().optional(),
    can_view: z.boolean().default(false),
    can_release: z.boolean().default(true),
    status: browserHandoffStatusSchema,
    expires_at: isoTimestampSchema,
  })
  .strict();
export type BrowserHandoffPart = z.infer<typeof browserHandoffPartSchema>;

const KNOWN_PART_TYPES = [
  "text",
  "task_status",
  "artifact",
  "approval_request",
  "briefing",
  "memory_update",
  "question",
  "browser_handoff",
] as const;

const partUnion = z.discriminatedUnion("type", [
  textPartSchema,
  taskStatusPartSchema,
  artifactPartSchema,
  approvalRequestPartSchema,
  briefingPartSchema,
  memoryUpdatePartSchema,
  questionPartSchema,
  browserHandoffPartSchema,
]);

/**
 * One run produces one user-visible message made of several parts. Unknown
 * part types degrade to plain text instead of breaking message rendering.
 */
export const messagePartSchema = z.preprocess((value) => {
  if (!value || typeof value !== "object") return { type: "text", text: String(value ?? "") };
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (typeof type === "string" && !KNOWN_PART_TYPES.includes(type as "text")) {
    const { type: _ignored, ...rest } = record;
    return { type: "text", text: JSON.stringify(rest) };
  }
  return record;
}, partUnion);
export type MessagePart = z.infer<typeof partUnion>;
export type MessagePartType = MessagePart["type"];

/* ------------------------------------------------------------------ */
/* Message lineage & Outbox                                            */
/* ------------------------------------------------------------------ */

export const messageLineageSchema = z.object({
  turn_id: idSchema,
  trigger_type: triggerTypeSchema,
  trigger_source: triggerSourceSchema,
  origin_message_id: idSchema.nullable(),
  source_channel: channelSchema.default("web"),
  is_final: z.boolean(),
});
export type MessageLineage = z.infer<typeof messageLineageSchema>;

export const outboxTargetChannelSchema = z.union([
  z.literal("chat:web"),
  z.literal("chat:feishu"),
  z.literal("chat"),
  z.string().regex(/^task:[A-Za-z0-9_-]+$/),
]);
export type OutboxTargetChannel = z.infer<typeof outboxTargetChannelSchema>;

export const outboxMessageSchema = z.object({
  id: idSchema,
  target_channel: outboxTargetChannelSchema,
  channel: channelSchema.default("web"),
  parts: z.array(messagePartSchema),
  lineage: messageLineageSchema,
  notified: z.boolean(),
  dispatch_status: z.enum(["pending", "sent"]),
  created_at: isoTimestampSchema,
});
export type OutboxMessage = z.infer<typeof outboxMessageSchema>;

/* ------------------------------------------------------------------ */
/* Notifications & Web Push                                            */
/* ------------------------------------------------------------------ */

export const notificationPreferencesSchema = z.object({
  enabled: z.boolean(),
  categories: z.object({
    approval: z.boolean(),
    briefing: z.boolean(),
    proactive: z.boolean(),
  }),
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;
export const defaultNotificationPreferences: NotificationPreferences = {
  enabled: false,
  categories: { approval: true, briefing: true, proactive: true },
};

export const pushUnsubscribeSchema = z.object({
  endpoint: z
    .url({ protocol: /^https$/ })
    .max(4096)
    .pipe(
      z.string().refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && !url.hash;
      }),
    ),
});
export const pushSubscribeSchema = pushUnsubscribeSchema.extend({
  keys: z.object({
    p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
});
export type PushSubscribeRequest = z.infer<typeof pushSubscribeSchema>;

export const pushSubscriptionSchema = pushSubscribeSchema.extend({
  user_agent: z.string().max(512),
  created_at: isoTimestampSchema,
});
export type PushSubscriptionRecord = z.infer<typeof pushSubscriptionSchema>;

export const pushConfigSchema = z.object({
  vapid_configured: z.boolean(),
  vapid_public_key: z.string().nullable(),
  preferences: notificationPreferencesSchema,
  subscription_count: z.number().int().min(0).max(10),
});
export type PushConfig = z.infer<typeof pushConfigSchema>;

/* ------------------------------------------------------------------ */
/* Chat & Channel                                                      */
/* ------------------------------------------------------------------ */

export const userMessageSchema = z.strictObject({
  id: idSchema,
  session_id: idSchema,
  channel: channelSchema.default("web"),
  content: z.string(),
  referenced_moment_ids: z.array(idSchema).optional(),
  referenced_artifact_refs: artifactRefsSchema.optional(),
  turn_id: idSchema.nullable(),
  created_at: isoTimestampSchema,
});
export type UserMessage = z.infer<typeof userMessageSchema>;

export const chatHistoryResponseSchema = z.object({
  messages: z.array(outboxMessageSchema),
  user_messages: z.array(userMessageSchema),
  next_cursor: isoTimestampSchema.nullable(),
});
export type ChatHistoryResponse = z.infer<typeof chatHistoryResponseSchema>;

export const chatSendSchema = z
  .strictObject({
    text: z.string().trim().max(20_000).optional(),
    handoff_moment_ids: z.array(idSchema).max(20).optional(),
    handoff_thread_ids: z.array(idSchema).max(10).optional(),
    artifact_refs: inputArtifactRefsSchema.optional(),
    channel: channelSchema.optional(),
    client_event_id: clientEventIdSchema.optional(),
  })
  .refine(
    (v) =>
      Boolean(v.text?.trim()) ||
      Boolean(v.handoff_moment_ids?.length) ||
      Boolean(v.handoff_thread_ids?.length) ||
      Boolean(v.artifact_refs?.length),
    {
      message: "text, handoff_moment_ids, handoff_thread_ids, or artifact_refs is required",
    },
  );
export type ChatSendRequest = z.infer<typeof chatSendSchema>;

export const chatSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
export type ChatSearchQuery = z.infer<typeof chatSearchQuerySchema>;

export const chatSearchHitSchema = z.object({
  id: idSchema,
  role: z.enum(["user", "assistant"]),
  channel: channelSchema,
  snippet: z.string(),
  created_at: isoTimestampSchema,
});
export type ChatSearchHit = z.infer<typeof chatSearchHitSchema>;

export const chatSearchResponseSchema = z.object({
  items: z.array(chatSearchHitSchema),
});
export type ChatSearchResponse = z.infer<typeof chatSearchResponseSchema>;

export const acceptedResponseSchema = z.object({
  accepted: z.literal(true),
  event_id: idSchema,
  session_id: idSchema,
});
export type AcceptedResponse = z.infer<typeof acceptedResponseSchema>;

export const channelEventSchema = z.object({
  id: idSchema,
  channel: channelSchema,
  external_event_id: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  chat_id: z.string().nullable(),
  sender_id: z.string().nullable(),
  message_id: z.string().nullable(),
  outbox_id: idSchema.nullable(),
  status: z.enum(["received", "processed", "sent", "failed"]),
  error: z.string().nullable(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type ChannelEvent = z.infer<typeof channelEventSchema>;

/* ------------------------------------------------------------------ */
/* Generic Approvals (HITL for VPS Machine & restricted MCP tools)     */
/* ------------------------------------------------------------------ */

export const approvalSchema = z.object({
  id: idSchema,
  session_id: idSchema,
  task_id: idSchema.nullable(),
  run_id: idSchema.nullable(),
  authorized_machine_id: idSchema.nullable().optional(),
  tool_name: z.string(),
  tool_call_id: z.string(),
  action_summary: z.string(),
  risk_level: riskLevelSchema,
  payload: z.record(z.string(), z.unknown()),
  editable_fields: z.array(editableFieldSchema),
  edited_params: z.record(z.string(), z.string()).nullable(),
  execution_result: z.record(z.string(), z.unknown()).nullable(),
  status: approvalStatusSchema,
  expires_at: isoTimestampSchema,
  created_at: isoTimestampSchema,
  resolved_at: isoTimestampSchema.nullable(),
});
export type Approval = z.infer<typeof approvalSchema>;

export const approvalSummarySchema = z.object({
  id: idSchema,
  session_id: idSchema,
  session_kind: sessionKindSchema.nullable(),
  task_id: idSchema.nullable(),
  authorized_machine_id: idSchema.nullable().optional(),
  tool_name: z.string(),
  action_summary: z.string(),
  risk_level: riskLevelSchema,
  status: approvalStatusSchema,
  expires_at: isoTimestampSchema,
  created_at: isoTimestampSchema,
});
export type ApprovalSummary = z.infer<typeof approvalSummarySchema>;

export const approvalResolveSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  edited_params: z.record(z.string(), z.string()).optional(),
  note: z.string().trim().max(500).optional(),
  client_event_id: clientEventIdSchema.optional(),
});
export type ApprovalResolveRequest = z.infer<typeof approvalResolveSchema>;

/* ------------------------------------------------------------------ */
/* Unified Tasks & TaskRuns (one-off + scheduled Routine)              */
/* ------------------------------------------------------------------ */

export const taskSourceSchema = z.enum([
  "user_request",
  "agent_delegation",
  "routine_schedule",
  "follow_up_timer",
  "briefing_schedule",
  "dreaming_schedule",
  "memory_import",
]);
export type TaskSource = z.infer<typeof taskSourceSchema>;

export const runConclusionSchema = z.object({
  kind: productionKindSchema,
  summary: z.string(),
  user_facing_message: z.string().optional(),
});
export type RunConclusion = z.infer<typeof runConclusionSchema>;

/** A task callback carries published revisions only, never the input references. */
export const taskReceiptSchema = z.strictObject({
  task_id: idSchema,
  run_id: idSchema,
  status: taskRunStatusSchema,
  summary: z.string(),
  published_artifact_refs: artifactRefsSchema,
});
export type TaskReceipt = z.infer<typeof taskReceiptSchema>;

export const taskCallbackSchema = taskReceiptSchema.extend({
  title: z.string(),
  user_facing_message: z.string().nullable(),
  origin_channel: channelSchema,
  target_channel: channelSchema,
  is_scheduled: z.boolean(),
  created_at: z.int().nonnegative(),
});
export type TaskCallback = z.infer<typeof taskCallbackSchema>;

export const taskScheduleSchema = z.object({
  crons: z.array(z.string()),
  times: z.array(z.string()),
  timezone: z.string().default("Asia/Shanghai"),
  status: scheduleStatusSchema,
  once: z.boolean().default(false),
  next_run_at: isoTimestampSchema.nullable(),
});
export type TaskSchedule = z.infer<typeof taskScheduleSchema>;

/** Each TaskRun maps 1:1 to an isolated pi-durable Conversation. */
export const taskRunSchema = z.strictObject({
  id: idSchema,
  task_id: idSchema,
  conversation_id: z.number().int().nullable(),
  status: taskRunStatusSchema,
  trigger_type: triggerTypeSchema,
  trigger_source: triggerSourceSchema,
  source_channel: channelSchema.default("web"),
  turn_id: idSchema.nullable(),
  origin_message_id: idSchema.nullable(),
  conclusion: runConclusionSchema.nullable(),
  artifact_refs: artifactRefsSchema.default([]),
  prior_artifact_refs: artifactRefsSchema.optional(),
  authorized_machine_id: idSchema.nullable().optional(),
  memory_import_path: z.string().nullable().optional(),
  has_unseen_result: z.boolean(),
  started_at: isoTimestampSchema,
  completed_at: isoTimestampSchema.nullable(),
  updated_at: isoTimestampSchema,
});
export type TaskRun = z.infer<typeof taskRunSchema>;

export const taskTriggerSchema = z.object({
  id: idSchema,
  task_id: idSchema,
  trigger_kind: triggerKindSchema,
  cron_expr: z.string().nullable(),
  fire_at: isoTimestampSchema.nullable(),
  timezone: z.string().default("Asia/Shanghai"),
  target_channel: channelSchema.default("web"),
  authorized_machine_id: idSchema.nullable().optional(),
  enabled: z.boolean(),
  overlap_policy: overlapPolicySchema.default("skip"),
  misfire_grace_ms: z.number().int().nonnegative().default(1_800_000),
  next_fire_at: isoTimestampSchema.nullable(),
  last_fired_at: isoTimestampSchema.nullable(),
});
export type TaskTrigger = z.infer<typeof taskTriggerSchema>;

export const taskSchema = z.strictObject({
  id: idSchema,
  kind: taskKindSchema,
  title: z.string(),
  prompt: z.string(),
  status: taskStatusSchema,
  source: taskSourceSchema,
  source_artifact_refs: artifactRefsSchema.optional(),
  authorized_machine_id: idSchema.nullable().optional(),
  source_channel: channelSchema.default("web"),
  effort: taskEffortSchema.default("medium"),
  origin_channel: channelSchema.default("web"),
  target_channel: channelSchema.default("web"),
  is_system: z.boolean().default(false),
  expected_outputs: z.array(z.string()).default([]),
  triggers: z.array(taskTriggerSchema).default([]),
  schedule: taskScheduleSchema.nullable(),
  latest_run_id: idSchema.nullable(),
  latest_conclusion: runConclusionSchema.nullable(),
  turn_id: idSchema.nullable(),
  origin_message_id: idSchema.nullable(),
  has_unseen_result: z.boolean(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Task = z.infer<typeof taskSchema>;

export const taskStepSchema = z.object({
  id: idSchema,
  run_id: idSchema.optional(),
  step_name: z.string(),
  status: z.enum(["started", "done", "failed"]),
  detail: z.string(),
  created_at: isoTimestampSchema,
});
export type TaskStep = z.infer<typeof taskStepSchema>;

export const taskDetailSchema = z.object({
  task: taskSchema,
  runs: z.array(taskRunSchema),
  latest_steps: z.array(taskStepSchema),
  artifacts: z.array(artifactRevisionSummarySchema),
  messages: z.array(outboxMessageSchema),
  user_messages: z.array(userMessageSchema),
});
export type TaskDetail = z.infer<typeof taskDetailSchema>;

export const createTaskSchema = z
  .strictObject({
    kind: taskKindSchema.default("one_off"),
    title: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(20_000),
    effort: taskEffortSchema.optional(),
    target_channel: channelSchema.optional(),
    fire_at: isoTimestampSchema.optional(),
    crons: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
    times: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    once: z.boolean().optional(),
    source_moment_ids: z.array(idSchema).max(20).optional(),
    source_artifact_refs: inputArtifactRefsSchema.optional(),
    authorized_machine_id: idSchema.optional(),
    memory_import_path: z.string().trim().min(1).max(512).optional(),
    memory_import_attachment_refs: z.array(z.string().trim().min(1).max(1024)).max(20).optional(),
    client_event_id: clientEventIdSchema.optional(),
  })
  .refine((v) => v.kind !== "routine" || Boolean((v.crons && v.crons.length > 0) || v.fire_at), {
    message: "routine tasks require at least one cron expression or fire_at",
  });
export type CreateTaskRequest = z.infer<typeof createTaskSchema>;

export const updateTaskSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(20_000).optional(),
  effort: taskEffortSchema.optional(),
  target_channel: channelSchema.optional(),
  fire_at: isoTimestampSchema.nullable().optional(),
  crons: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
  times: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  schedule_status: scheduleStatusSchema.optional(),
  once: z.boolean().optional(),
  source_artifact_refs: inputArtifactRefsSchema.optional(),
  authorized_machine_id: idSchema.nullable().optional(),
});
export type UpdateTaskRequest = z.infer<typeof updateTaskSchema>;

export const taskReplySchema = z.strictObject({
  text: nonEmptyTextSchema,
  strategy: taskUpdateStrategySchema.default("steer"),
  source_artifact_refs: inputArtifactRefsSchema.optional(),
  client_event_id: clientEventIdSchema.optional(),
});
export type TaskReplyRequest = z.infer<typeof taskReplySchema>;

export const taskListQuerySchema = z.object({
  kind: taskKindSchema.optional(),
  status: taskStatusSchema.optional(),
  source: taskSourceSchema.optional(),
});
export type TaskListQuery = z.infer<typeof taskListQuerySchema>;

/* ------------------------------------------------------------------ */
/* Execution profile                                                   */
/* ------------------------------------------------------------------ */

export const modelTierSchema = z.enum(["fast", "balanced", "deep"]);
export type ModelTier = z.infer<typeof modelTierSchema>;

export const costTierSchema = z.enum(["economy", "standard", "premium"]);
export type CostTier = z.infer<typeof costTierSchema>;

/** `accumulated` replays the session history; `self_contained` starts clean. */
export const contextBaselineSchema = z.enum(["accumulated", "self_contained"]);
export type ContextBaseline = z.infer<typeof contextBaselineSchema>;

export const toolSetSchema = z.enum(["channel_root", "task", "dreaming"]);
export type ToolSet = z.infer<typeof toolSetSchema>;

export const executionProfileSchema = z.object({
  model_tier: modelTierSchema,
  cost_tier: costTierSchema,
  context_baseline: contextBaselineSchema,
  tool_set: toolSetSchema,
});
export type ExecutionProfile = z.infer<typeof executionProfileSchema>;

export const profileSettingsSchema = z.object({
  model_tier: modelTierSchema.nullable().optional(),
  cost_tier: costTierSchema.nullable().optional(),
});
export type ProfileSettings = z.infer<typeof profileSettingsSchema>;

export const profileSettingsResponseSchema = z.object({
  model_tier: modelTierSchema.nullable(),
  cost_tier: costTierSchema.nullable(),
});
export type ProfileSettingsResponse = z.infer<typeof profileSettingsResponseSchema>;

/* ------------------------------------------------------------------ */
/* 3-Layer Filesystem Memory & Dreaming                                */
/* ------------------------------------------------------------------ */

export const memoryFileSummarySchema = z.object({
  path: z.string(),
  title: z.string(),
  updated_at: isoTimestampSchema,
});
export type MemoryFileSummary = z.infer<typeof memoryFileSummarySchema>;

export const memoryFolderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u)
  .refine(
    (name) =>
      !name.includes("..") && !/^(instructions|memory\.md|profile\.md|soul\.md)$/i.test(name),
    "文件夹名称不可用",
  );
export const memoryFolderCreateSchema = z.object({ name: memoryFolderNameSchema }).strict();
export type MemoryFolderCreateRequest = z.infer<typeof memoryFolderCreateSchema>;

export const memoryFolderSchema = z.object({
  name: z.string(),
  files: z.array(memoryFileSummarySchema),
});
export type MemoryFolder = z.infer<typeof memoryFolderSchema>;

export const memoryTreeSchema = z.object({
  core_index_path: z.literal("MEMORY.md"),
  profile_path: z.literal("PROFILE.md").default("PROFILE.md"),
  folders: z.array(memoryFolderSchema),
});
export type MemoryTree = z.infer<typeof memoryTreeSchema>;

export const memoryRevisionSchema = z.object({
  id: idSchema,
  prev_md: z.string().nullable(),
  next_md: z.string().nullable(),
  prev_version: z.int().nonnegative().nullable().optional(),
  next_version: z.int().nonnegative().nullable().optional(),
  source_run_id: idSchema.nullable(),
  created_at: isoTimestampSchema,
});
export type MemoryRevision = z.infer<typeof memoryRevisionSchema>;

export const memorySourceSchema = z.object({
  actor: z.string(),
  run_id: idSchema.nullable(),
  at: isoTimestampSchema,
});
export type MemorySource = z.infer<typeof memorySourceSchema>;

export const memoryReferenceSchema = z.object({
  run_id: idSchema,
  created_at: isoTimestampSchema,
});
export type MemoryReference = z.infer<typeof memoryReferenceSchema>;

export const memoryFileSchema = z.object({
  path: z.string(),
  folder: z.string(),
  title: z.string(),
  content_md: z.string(),
  version: z.number().int().positive(),
  updated_by: z.string(),
  updated_at: isoTimestampSchema,
  source: memorySourceSchema.nullable(),
  references: z.array(memoryReferenceSchema),
  revisions: z.array(memoryRevisionSchema),
});
export type MemoryFile = z.infer<typeof memoryFileSchema>;

export const memorySearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  folder: z.string().trim().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
export type MemorySearchQuery = z.infer<typeof memorySearchQuerySchema>;

export const memorySearchHitSchema = z.object({
  path: z.string(),
  folder: z.string(),
  title: z.string(),
  snippet: z.string(),
  updated_at: isoTimestampSchema,
});
export type MemorySearchHit = z.infer<typeof memorySearchHitSchema>;

export const memorySearchResponseSchema = z.object({
  items: z.array(memorySearchHitSchema),
});
export type MemorySearchResponse = z.infer<typeof memorySearchResponseSchema>;

export const MEMORY_IMPORT_LIMIT = 10 * 1024 * 1024;
export const MEMORY_IMPORT_TYPES = {
  md: "text/markdown",
  txt: "text/plain",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
} as const;

export const memoryImportFileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(255, "文件名过长")
    .refine(
      (name) =>
        !/[\\/\r\n]/.test(name) &&
        /\.[^.]+$/.test(name) &&
        Object.hasOwn(MEMORY_IMPORT_TYPES, name.split(".").pop()!.toLowerCase()),
      "支持 MD、TXT、PDF、DOCX 和常见图片，DOC 请先转为 DOCX 或 PDF",
    ),
  size: z.number().int().positive("文件为空").max(MEMORY_IMPORT_LIMIT, "文件不能超过 10 MB"),
});

export const memoryImportOptionsSchema = z.object({
  folder: memoryFolderNameSchema.optional(),
  organize: z.boolean().default(true),
});
export type MemoryImportOptions = z.infer<typeof memoryImportOptionsSchema>;

export const memoryImportResponseSchema = z.object({
  file: memoryFileSchema,
  folder: memoryFolderNameSchema,
  r2_key: z.string().min(1),
  extracted_chars: z.number().int().nonnegative(),
  task_id: idSchema.optional(),
  warning: z.string().optional(),
});
export type MemoryImportResponse = z.infer<typeof memoryImportResponseSchema>;

export const memoryWriteOutcomeSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("written"),
    path: z.string(),
    version: z.number().int().positive(),
  }),
  z.object({
    status: z.literal("unchanged"),
    path: z.string(),
    version: z.number().int().positive(),
  }),
  z.object({
    status: z.literal("conflict"),
    path: z.string(),
    version: z.number().int().nonnegative(),
    expected_version: z.number().int().positive().nullable(),
  }),
]);
export type MemoryWriteOutcome = z.infer<typeof memoryWriteOutcomeSchema>;

export const memorySaveSchema = z.object({
  path: z.string().trim().min(1).max(200),
  content_md: memoryContentSchema,
  expected_version: z.number().int().nonnegative(),
});
export type MemorySaveRequest = z.infer<typeof memorySaveSchema>;

export const memoryDeleteQuerySchema = z.object({
  path: memorySaveSchema.shape.path,
  expected_version: z.coerce.number().int().positive(),
});
export type MemoryDeleteQuery = z.infer<typeof memoryDeleteQuerySchema>;

export const dreamingDiffSchema = z.object({
  run_id: idSchema,
  created_at: isoTimestampSchema,
  files: z.array(
    z.object({
      path: z.string(),
      prev_md: z.string().nullable(),
      next_md: z.string().nullable(),
    }),
  ),
});
export type DreamingDiff = z.infer<typeof dreamingDiffSchema>;

/* ------------------------------------------------------------------ */
/* Settings (4 groups: account / model / capabilities / general)       */
/* ------------------------------------------------------------------ */

const secretInputSchema = z
  .string()
  .trim()
  .max(4096)
  .regex(/^[\x21-\x7e]*$/)
  .optional();

const budgetSchema = z.number().int().nonnegative().nullable();

const keyStatusSchema = z.object({
  configured: z.boolean(),
  source: z.enum(["ui", "env", "none"]),
  masked_key: z.string().nullable(),
});

const httpsBaseUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!value) return true;
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      );
    } catch {
      return false;
    }
  }, "请输入 HTTPS 服务地址");

const mcpEndpointUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.hash) return false;
      if (url.protocol === "https:") return true;
      return (
        url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
      );
    } catch {
      return false;
    }
  }, "请输入有效的 HTTPS（或本地 HTTP）MCP 服务地址");

/* Group 1: Account & Security */
export const accountSettingsSchema = z.object({
  auth_mode: z.literal("passcode"),
  session_version: z.number().int().positive(),
});
export type AccountSettings = z.infer<typeof accountSettingsSchema>;

/* Group 2: Model & Usage */
export const modelAvailabilitySchema = z.enum(["unconfigured", "unverified", "ready", "blocked"]);
export type ModelAvailability = z.infer<typeof modelAvailabilitySchema>;

export const modelFailureReasonSchema = z.enum([
  "not_configured",
  "auth_failed",
  "invalid_model",
  "insufficient_balance",
  "daily_limit",
  "rate_limited",
  "unavailable",
]);
export type ModelFailureReason = z.infer<typeof modelFailureReasonSchema>;

export const modelFailureSchema = z.strictObject({
  reason: modelFailureReasonSchema,
  retry_after: z.int().nonnegative().optional(),
});
export type ModelFailure = z.infer<typeof modelFailureSchema>;

const modelFailureFields = modelFailureSchema.partial().shape;
export const modelStatusSchema = z.strictObject({
  availability: modelAvailabilitySchema,
  ...modelFailureFields,
});
export type ModelStatus = z.infer<typeof modelStatusSchema>;

export const modelProbeResponseSchema = z.object({
  ...modelFailureFields,
  status: z.enum(["healthy", "automatic", "cooldown", "daily_limit", "failed", "recovered"]),
});
export type ModelProbeResponse = z.infer<typeof modelProbeResponseSchema>;

export const modelProviderSchema = z.enum(["anthropic", "openai", "openai_compatible", "mock"]);
export type ModelProvider = z.infer<typeof modelProviderSchema>;

/** Aligned with @earendil-works/pi-ai EXTENDED_THINKING_LEVELS. */
export const thinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;

export const modelCapabilitiesSchema = z.object({
  reasoning: z.boolean(),
  vision: z.boolean(),
  context_window: z.number().int().nonnegative(),
  max_tokens: z.number().int().nonnegative(),
  thinking_levels: z.array(z.string()),
  cost_input_per_m: z.number().nonnegative(),
  cost_output_per_m: z.number().nonnegative(),
});
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const discoveredModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  catalog_match: z.boolean(),
  recommended_tier: modelTierSchema.nullable(),
  capabilities: modelCapabilitiesSchema.nullable(),
});
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;

export const modelDiscoverRequestSchema = z
  .object({
    provider: modelProviderSchema.nullable().optional(),
    base_url: httpsBaseUrlSchema.optional(),
    api_key: secretInputSchema,
  })
  .strict();
export type ModelDiscoverRequest = z.infer<typeof modelDiscoverRequestSchema>;

export const modelDiscoverResponseSchema = z.object({
  ...modelFailureFields,
  ok: z.boolean(),
  source: z.enum(["endpoint", "catalog", "mock"]),
  models: z.array(discoveredModelSchema),
  error: z.string().optional(),
});
export type ModelDiscoverResponse = z.infer<typeof modelDiscoverResponseSchema>;

export const modelTierModelsSchema = z
  .object({
    fast: z.string().trim().max(256).optional(),
    balanced: z.string().trim().max(256).optional(),
    deep: z.string().trim().max(256).optional(),
  })
  .strict();
export type ModelTierModels = z.infer<typeof modelTierModelsSchema>;

export const modelConfigUpdateSchema = z
  .object({
    provider: modelProviderSchema.nullable().optional(),
    base_url: httpsBaseUrlSchema.optional(),
    model: z.string().trim().max(256).optional(),
    api_key: secretInputSchema,
    thinking_level: thinkingLevelSchema.nullable().optional(),
    daily_token_budget: budgetSchema.optional(),
    tier_models: modelTierModelsSchema.optional(),
  })
  .strict();
export type ModelConfigUpdate = z.infer<typeof modelConfigUpdateSchema>;

export const modelConfigSchema = keyStatusSchema.extend({
  ...modelStatusSchema.shape,
  provider: modelProviderSchema,
  base_url: z.string(),
  model: z.string(),
  thinking_level: thinkingLevelSchema.nullable().default(null),
  daily_token_budget: budgetSchema,
  tier_models: z
    .object({
      fast: z.string(),
      balanced: z.string(),
      deep: z.string(),
    })
    .default({ fast: "", balanced: "", deep: "" }),
  active_capabilities: modelCapabilitiesSchema.nullable().optional(),
});
export type ModelConfig = z.infer<typeof modelConfigSchema>;

const usageCount = z.number().int().nonnegative();
const usageTotalsSchema = z.object({
  input_tokens: usageCount,
  output_tokens: usageCount,
  total_tokens: usageCount,
  calls: usageCount,
  unclassified_tokens: usageCount,
});
export const settingsUsageSchema = z.object({
  today: usageTotalsSchema,
  last_7_days: usageTotalsSchema,
  last_30_days: usageTotalsSchema,
  daily: z.array(usageTotalsSchema.extend({ date: z.string() })),
  daily_token_budget: budgetSchema,
  budget_exhausted: z.boolean(),
  circuit_open: z.boolean(),
});
export type SettingsUsage = z.infer<typeof settingsUsageSchema>;

/* Group 3: Capabilities & Connectors (Search, Feishu DM, MCP, Skills, VPS Machine) */
export const searchCapabilitySchema = keyStatusSchema.extend({
  enabled: z.boolean(),
  error: z.literal("SECRET_DECRYPT_FAILED").optional(),
});
export type SearchCapability = z.infer<typeof searchCapabilitySchema>;

export const searchCapabilityUpdateSchema = z
  .object({
    api_key: secretInputSchema,
    enabled: z.boolean().optional(),
  })
  .strict();
export type SearchCapabilityUpdate = z.infer<typeof searchCapabilityUpdateSchema>;

export const feishuConfigSchema = z.object({
  configured: z.boolean(),
  source: z.enum(["ui", "env", "none"]),
  enabled: z.boolean(),
  app_id: z.string(),
  masked_app_secret: z.string().nullable(),
  masked_verification_token: z.string().nullable(),
  masked_encrypt_key: z.string().nullable(),
  allowed_open_id: z.string(),
  webhook_path: z.string().default("/api/channels/feishu/webhook"),
  error: z.literal("SECRET_DECRYPT_FAILED").optional(),
});
export type FeishuConfig = z.infer<typeof feishuConfigSchema>;

export const feishuConfigUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    app_id: z.string().trim().max(128).optional(),
    app_secret: secretInputSchema,
    verification_token: secretInputSchema,
    encrypt_key: secretInputSchema,
    allowed_open_id: z.string().trim().max(128).optional(),
  })
  .strict();
export type FeishuConfigUpdate = z.infer<typeof feishuConfigUpdateSchema>;

export const mcpTransportSchema = z.enum(["streamable_http", "sse"]);
export type McpTransport = z.infer<typeof mcpTransportSchema>;

export const mcpServerSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(80),
  url: z.string(),
  transport: mcpTransportSchema,
  enabled: z.boolean(),
  require_approval: z.boolean(),
  allowed_tools: z.array(z.string()),
  has_auth_header: z.boolean(),
  masked_auth_header: z.string().nullable(),
  last_checked_at: isoTimestampSchema.nullable(),
  last_status: z.enum(["unknown", "ok", "error"]),
  last_error: z.string().nullable(),
  tools_count: z.number().int().nonnegative(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type McpServer = z.infer<typeof mcpServerSchema>;

export const mcpServerCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    url: mcpEndpointUrlSchema,
    transport: mcpTransportSchema.default("streamable_http"),
    enabled: z.boolean().default(true),
    require_approval: z.boolean().default(true),
    allowed_tools: z.array(z.string().trim().min(1).max(128)).max(100).default([]),
    auth_header: z.string().trim().max(4096).optional(),
  })
  .strict();
export type McpServerCreateRequest = z.infer<typeof mcpServerCreateSchema>;

export const mcpServerUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    url: mcpEndpointUrlSchema.optional(),
    transport: mcpTransportSchema.optional(),
    enabled: z.boolean().optional(),
    require_approval: z.boolean().optional(),
    allowed_tools: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    auth_header: z.string().trim().max(4096).nullable().optional(),
  })
  .strict();
export type McpServerUpdateRequest = z.infer<typeof mcpServerUpdateSchema>;

export const skillItemSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(80),
  path: z.string().min(1).max(256),
  description: z.string().max(400),
  enabled: z.boolean(),
  source: z.enum(["builtin", "memory", "machine"]),
  updated_at: isoTimestampSchema,
});
export type SkillItem = z.infer<typeof skillItemSchema>;

export const skillUpdateSchema = z.object({ enabled: z.boolean() }).strict();
export type SkillUpdateRequest = z.infer<typeof skillUpdateSchema>;

export const machineRegisterSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    role: machineRoleSchema.optional(),
    trust_mode: machineTrustModeSchema.optional(),
  })
  .strict();
export type MachineRegisterRequest = z.infer<typeof machineRegisterSchema>;
const pairingCode = z.string().trim().min(24).max(128);
export const machinePairSchema = z
  .object({
    pairing_code: pairingCode,
    hostname: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[^\p{Cc}]+$/u)
      .optional(),
  })
  .strict();

export const machineInstallationCreateSchema = z
  .object({ role: z.enum(["primary", "server"]) })
  .strict();
export type MachineInstallationCreate = z.infer<typeof machineInstallationCreateSchema>;
const reportedStage = z.enum(["checking", "downloading", "verifying", "failed"]);
export const machineInstallationProgressSchema = z
  .object({ pairing_code: pairingCode, stage: reportedStage })
  .strict();
export type MachineInstallationProgress = z.infer<typeof machineInstallationProgressSchema>;
export const machineInstallationStatusSchema = machineInstallationCreateSchema.extend({
  id: idSchema,
  stage: z.enum(["waiting", ...reportedStage.options, "paired", "online", "expired"]),
  expires_at: isoTimestampSchema,
  node_id: idSchema.nullable(),
  error: z.string().max(256).nullable(),
});
export type MachineInstallationStatus = z.infer<typeof machineInstallationStatusSchema>;
export const machineInstallationSchema = machineInstallationStatusSchema.extend({
  pairing_code: pairingCode,
  install_sh_path: z.enum(["/api/machine/install-linux.sh", "/api/machine/install.sh"]),
});
export type MachineInstallation = z.infer<typeof machineInstallationSchema>;
export const machinePatchSchema = machineRegisterSchema
  .partial()
  .extend({
    enabled: z.boolean().optional(),
  })
  .strict();
export type MachinePatch = z.infer<typeof machinePatchSchema>;

export const machineMaintenanceSchema = z
  .object({
    action: z.enum(["update", "uninstall", "enable_updates", "disable_updates"]),
    confirm: idSchema.optional(),
  })
  .strict();
export type MachineMaintenance = z.infer<typeof machineMaintenanceSchema>;
export const machineReleaseSchema = z
  .object({
    version: z.string().regex(/^v\d+\.\d+\.\d+$/),
    baseUrl: z.url({ protocol: /^https$/ }),
  })
  .strict();
export const machineViewSchema = z
  .object({
    kind: z.enum(["browser", "desktop"]),
    mode: z.enum(["observe", "control"]),
    space: z.enum(["1", "2"]).default("1"),
  })
  .strict()
  .refine((v) => v.kind === "browser" || v.space === "1");
export type MachineView = z.infer<typeof machineViewSchema>;

export const machineViewReleaseRequestSchema = z
  .object({
    handoff_id: idSchema.optional(),
  })
  .strict();
export type MachineViewReleaseRequest = z.infer<typeof machineViewReleaseRequestSchema>;

export const machineViewReleaseResponseSchema = z
  .object({
    released: z.literal(true),
    resumed_handoff_ids: z.array(idSchema).optional(),
  })
  .strict();
export type MachineViewReleaseResponse = z.infer<typeof machineViewReleaseResponseSchema>;

export const machineNodeSchema = z.object({
  auto_update: z.boolean().optional(),
  id: idSchema,
  is_default: z.boolean().optional(),
  role: machineRoleSchema.default("companion"),
  trust_mode: machineTrustModeSchema.default("confirm_high_risk"),
  capabilities: z.array(z.string()).optional(),
  protocol_version: z.number().int().optional(),
  name: z.string().min(1).max(64),
  enabled: z.boolean(),
  status: machineNodeStatusSchema,
  has_token: z.boolean(),
  masked_token: z.string().nullable(),
  workspace_root: z.string(),
  hostname: z.string().nullable(),
  platform: z.string().nullable(),
  node_version: z.string().nullable(),
  uptime_sec: z.number().nonnegative().nullable(),
  disk_free_mb: z.number().nonnegative().nullable(),
  last_heartbeat_at: isoTimestampSchema.nullable(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type MachineNode = z.infer<typeof machineNodeSchema>;

export const machineNodeUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    workspace_root: z.string().trim().min(1).max(1024).optional(),
    rotate_token: z.boolean().optional(),
  })
  .strict();
export type MachineNodeUpdateRequest = z.infer<typeof machineNodeUpdateSchema>;

export const machineTokenRotateResponseSchema = z.object({
  node: machineNodeSchema,
  plain_token: z.string().min(16),
  ws_path: z.string().default("/api/machine/ws"),
});
export type MachineTokenRotateResponse = z.infer<typeof machineTokenRotateResponseSchema>;

export const machinePairingSchema = z.object({
  node: machineNodeSchema,
  pairing_code: z.string(),
  expires_at: isoTimestampSchema,
  ws_path: z.string(),
  install_sh_path: machineInstallationSchema.shape.install_sh_path.default(
    "/api/machine/install.sh",
  ),
  install_ps1_path: z.string().default("/api/machine/install.ps1"),
  bundle_sha256: z.string().optional(),
});
export type MachinePairing = z.infer<typeof machinePairingSchema>;

export const capabilitiesConfigSchema = z.object({
  search: searchCapabilitySchema,
  feishu: feishuConfigSchema,
  mcp_servers: z.array(mcpServerSchema),
  skills: z.array(skillItemSchema),
  machine: machineNodeSchema.nullable(),
  machines: z.array(machineNodeSchema).optional(),
});
export type CapabilitiesConfig = z.infer<typeof capabilitiesConfigSchema>;

export const capabilitiesConfigUpdateSchema = z
  .object({
    search: searchCapabilityUpdateSchema.optional(),
    feishu: feishuConfigUpdateSchema.optional(),
  })
  .strict();
export type CapabilitiesConfigUpdate = z.infer<typeof capabilitiesConfigUpdateSchema>;

export const capabilityTestSchema = z.discriminatedUnion("capability", [
  searchCapabilityUpdateSchema.extend({ capability: z.literal("search") }),
  feishuConfigUpdateSchema.extend({ capability: z.literal("feishu") }),
  z.object({ capability: z.literal("mcp"), server_id: idSchema }),
  z.object({ capability: z.literal("machine"), node_id: idSchema.optional() }),
]);
export type CapabilityTestRequest = z.infer<typeof capabilityTestSchema>;

export const connectionTestResponseSchema = z.object({
  ok: z.boolean(),
  latency_ms: z.number().int().nonnegative(),
  detail: z.string().optional(),
  error: z.string().optional(),
});
export type ConnectionTestResponse = z.infer<typeof connectionTestResponseSchema>;

export const modelTestResponseSchema = connectionTestResponseSchema.extend({
  ...modelFailureFields,
  model: z.string(),
});
export type ModelTestResponse = z.infer<typeof modelTestResponseSchema>;

/* Group 4: General */
export const generalSettingsSchema = z.strictObject({
  owner_display_name: z.string().trim().min(1).max(40),
  bot_name: z.string().max(40),
  avatar_url: z.string().nullable(),
  briefing_time: timeOfDaySchema,
  evening_briefing_time: timeOfDaySchema,
  timezone: z.string(),
  font_scale: fontScaleSchema,
  notifications: notificationPreferencesSchema,
});
export type GeneralSettings = z.infer<typeof generalSettingsSchema>;

export const settingsOverviewSchema = z.object({
  account: accountSettingsSchema,
  model: z.object({
    config: modelConfigSchema,
    profile: profileSettingsResponseSchema,
    usage: settingsUsageSchema,
  }),
  capabilities: capabilitiesConfigSchema,
  general: generalSettingsSchema,
});
export type SettingsOverview = z.infer<typeof settingsOverviewSchema>;

/* ------------------------------------------------------------------ */
/* Inspector & runtime observability                                   */
/* ------------------------------------------------------------------ */

export const timerRecordSchema = z.object({
  id: idSchema,
  kind: z.enum(["follow_up", "schedule"]),
  task_id: idSchema.nullable(),
  run_id: idSchema.nullable(),
  due_at: isoTimestampSchema,
  status: z.enum(["pending", "done", "cancelled"]),
  note: z.string().nullable(),
});
export type TimerRecord = z.infer<typeof timerRecordSchema>;

export const runTraceSchema = z.object({
  id: idSchema,
  session_id: idSchema,
  task_id: idSchema.nullable().optional(),
  run_id: idSchema.nullable().optional(),
  trigger_source: z.string(),
  batched_event_count: z.number().int().nonnegative(),
  steps_count: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative(),
  tokens_used: z.number().int().nonnegative(),
  outcome: runOutcomeSchema,
  production_kind: productionKindSchema.nullable(),
  created_at: isoTimestampSchema,
});
export type RunTrace = z.infer<typeof runTraceSchema>;

export const inspectorRuntimeTaskSchema = z.object({
  task_id: z.number().int(),
  conversation_id: z.number().int(),
  session_id: idSchema.nullable(),
  kind: z.string(),
  status: z.enum(["pending", "running", "waiting", "sleeping", "completing", "terminal"]),
  until: isoTimestampSchema.nullable(),
});
export type InspectorRuntimeTask = z.infer<typeof inspectorRuntimeTaskSchema>;

export const inspectorOverviewSchema = z.object({
  active_timers: z.array(timerRecordSchema),
  outbox_recent: z.array(outboxMessageSchema),
  pending_approvals: z.array(approvalSummarySchema),
  run_traces: z.array(runTraceSchema),
  latest_dreaming_diffs: z.array(dreamingDiffSchema),
  sleeping_tasks: z.array(inspectorRuntimeTaskSchema).optional(),
  stats: z.object({
    pending_outbox: z.number().int().nonnegative(),
    pending_approvals: z.number().int().nonnegative(),
    active_tasks: z.number().int().nonnegative(),
    artifacts_count: z.number().int().nonnegative(),
    memory_files: z.number().int().nonnegative(),
  }),
});
export type InspectorOverview = z.infer<typeof inspectorOverviewSchema>;

/* ------------------------------------------------------------------ */
/* Realtime frames (Web WSS /ws)                                       */
/* ------------------------------------------------------------------ */

export const wsFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("chat.stream_delta"),
    run_id: idSchema,
    delta_text: z.string(),
  }),
  z.object({ type: z.literal("outbox.message"), message: outboxMessageSchema }),
  z.object({ type: z.literal("message.created"), message: outboxMessageSchema }),
  z.object({ type: z.literal("user_message.created"), message: userMessageSchema }),
  z.object({ type: z.literal("approval.created"), message: outboxMessageSchema }),
  z.object({
    type: z.literal("approval.resolved"),
    approval_id: idSchema,
    status: approvalStatusSchema,
  }),
  z.object({
    type: z.literal("task.status_update"),
    task_id: idSchema,
    run_id: idSchema.optional(),
    status: taskStatusSchema,
    latest_step: z.string().optional(),
  }),
  z.object({
    type: z.literal("artifact.published"),
    artifact: artifactSummarySchema,
  }),
  z.object({
    type: z.literal("machine.status_update"),
    node_id: idSchema,
    status: machineNodeStatusSchema,
    hostname: z.string().nullable().optional(),
    last_heartbeat_at: isoTimestampSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal("dreaming.completed"),
    run_id: idSchema,
    changed_files_count: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("moments.updated"),
  }),
  z.object({
    type: z.literal("briefing.updated"),
    date: dateKeySchema,
    period: briefingPeriodSchema,
    notify: z.boolean(),
  }),
  z.object({ type: z.literal("ping") }),
]);
export type WsFrame = z.infer<typeof wsFrameSchema>;

/* ------------------------------------------------------------------ */
/* Daily briefings & companion diaries (preserved daily rhythm)        */
/* ------------------------------------------------------------------ */

export const briefingSectionItemSchema = z.object({
  title: z.string(),
  detail: z.string().optional(),
});
export type BriefingSectionItem = z.infer<typeof briefingSectionItemSchema>;

export const briefingSectionSchema = z.object({
  tag: z.string(),
  title: z.string(),
  summary: z.string().optional(),
  items: z.array(briefingSectionItemSchema),
  suggested_prompt: z.string().optional(),
});
export type BriefingSection = z.infer<typeof briefingSectionSchema>;

export const dailyBriefingSchema = z.object({
  date: dateKeySchema,
  period: briefingPeriodSchema.default("morning"),
  title: z.string(),
  summary: z.string(),
  sections: z.array(briefingSectionSchema),
  highlights: z.array(z.string()),
  pending_reminders: z.array(
    z.object({
      title: z.string(),
      suggested_prompt: z.string(),
    }),
  ),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type DailyBriefing = z.infer<typeof dailyBriefingSchema>;

export const briefingListResponseSchema = z.object({
  briefing_time: z.string(),
  evening_briefing_time: z.string(),
  preference: z.string(),
  evening_preference: z.string(),
  items: z.array(dailyBriefingSchema),
});
export type BriefingListResponse = z.infer<typeof briefingListResponseSchema>;

export const briefingPreferenceUpdateSchema = z.object({
  preference: z.string().trim().max(2000),
  period: briefingPeriodSchema.optional(),
});
export type BriefingPreferenceUpdateRequest = z.infer<typeof briefingPreferenceUpdateSchema>;

export const briefingGenerateRequestSchema = z.object({
  date: dateKeySchema.optional(),
  period: briefingPeriodSchema.optional(),
});
export type BriefingGenerateRequest = z.infer<typeof briefingGenerateRequestSchema>;

export const companionDiarySchema = z.object({
  date: dateKeySchema,
  title: z.string(),
  content_md: z.string(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type CompanionDiary = z.infer<typeof companionDiarySchema>;

export const diaryListResponseSchema = z.object({
  items: z.array(companionDiarySchema),
});
export type DiaryListResponse = z.infer<typeof diaryListResponseSchema>;

export const diaryUpdateSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  content_md: z.string().max(50_000),
});
export type DiaryUpdateRequest = z.infer<typeof diaryUpdateSchema>;

export const diaryGenerateRequestSchema = z.object({
  date: dateKeySchema.optional(),
});
export type DiaryGenerateRequest = z.infer<typeof diaryGenerateRequestSchema>;

/* ------------------------------------------------------------------ */
/* Health & Observability                                              */
/* ------------------------------------------------------------------ */

export const healthStateSchema = z.enum(["ok", "degraded", "unknown"]);
export type HealthState = z.infer<typeof healthStateSchema>;

export const processLivenessResponseSchema = z.object({
  status: z.literal("ok"),
  process: z.literal("ok"),
  version: z.string(),
  timestamp: isoTimestampSchema,
});
export type ProcessLivenessResponse = z.infer<typeof processLivenessResponseSchema>;

export const publicHealthResponseSchema = z.object({
  status: healthStateSchema,
  process: z.literal("ok"),
  dependencies: healthStateSchema,
  version: z.string(),
  timestamp: isoTimestampSchema,
});
export type PublicHealthResponse = z.infer<typeof publicHealthResponseSchema>;

export const dependencyCheckSchema = z.object({
  status: healthStateSchema,
  latency_ms: z.number().int().nonnegative(),
  error_category: z.string().optional(),
  detail: z.string().optional(),
});
export type DependencyCheck = z.infer<typeof dependencyCheckSchema>;

export const healthDiagnosticEventSchema = z.object({
  correlation_id: z.string(),
  timestamp: isoTimestampSchema,
  event: z.string(),
  error_category: z.string(),
  duration_ms: z.number().int().nonnegative(),
  summary: z.string(),
});
export type HealthDiagnosticEvent = z.infer<typeof healthDiagnosticEventSchema>;

export const detailedHealthResponseSchema = publicHealthResponseSchema.extend({
  correlation_id: z.string(),
  checks: z.object({
    sqlite: dependencyCheckSchema,
    r2: dependencyCheckSchema,
    model: dependencyCheckSchema.extend({
      availability: modelAvailabilitySchema.optional(),
      reason: modelFailureReasonSchema.optional(),
      circuit_open: z.boolean().optional(),
    }),
    scheduler: dependencyCheckSchema.extend({
      pending_triggers: z.number().int().nonnegative().optional(),
      running_runs: z.number().int().nonnegative().optional(),
      alarm_scheduled: z.boolean().optional(),
    }),
    backup: dependencyCheckSchema.extend({
      wired: z.boolean(),
    }),
    feishu: dependencyCheckSchema.extend({
      enabled: z.boolean(),
    }),
    machine: dependencyCheckSchema.extend({
      online_count: z.number().int().nonnegative(),
      total_count: z.number().int().nonnegative(),
    }),
  }),
  recent_events: z.array(healthDiagnosticEventSchema),
});
export type DetailedHealthResponse = z.infer<typeof detailedHealthResponseSchema>;

export const systemStatusSchema = z.object({
  version: z.string(),
  checked_at: isoTimestampSchema,
  backup: z.object({
    status: healthStateSchema,
    verified_at: isoTimestampSchema.nullable(),
  }),
  model: z.object({
    status: healthStateSchema,
    verified_at: isoTimestampSchema.nullable(),
  }),
  scheduler: z.object({
    status: healthStateSchema,
  }),
  machine: z.object({
    status: healthStateSchema,
    online_count: z.number().int().nonnegative(),
    total_count: z.number().int().nonnegative(),
  }),
  storage: z.object({
    sqlite: healthStateSchema,
    r2: healthStateSchema,
  }),
});
export type SystemStatus = z.infer<typeof systemStatusSchema>;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    correlation_id: z.string().optional(),
    ...modelFailureFields,
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
