import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export const idSchema = z.string().min(1).max(128);
export const isoTimestampSchema = z.string().min(1);
export const nonEmptyTextSchema = z.string().trim().min(1).max(20_000);
export const clientEventIdSchema = z.string().min(8).max(128);

export const sessionKindSchema = z.enum(["main_chat", "task", "routine_run", "dreaming"]);
export type SessionKind = z.infer<typeof sessionKindSchema>;

export const runOutcomeSchema = z.enum(["sent", "silent", "deferred", "failed"]);
export type RunOutcome = z.infer<typeof runOutcomeSchema>;

export const taskStatusSchema = z.enum([
  "running",
  "waiting_approval",
  "done",
  "failed",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const approvalStatusSchema = z.enum(["pending", "approved", "rejected", "expired"]);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

/* ------------------------------------------------------------------ */
/* Companion & auth                                                    */
/* ------------------------------------------------------------------ */

export const companionSchema = z.object({
  name: z.string().max(40),
  avatar_url: z.string().nullable(),
  focus_areas: z.array(z.string().min(1).max(40)).max(8),
  quiet_mode: z.boolean(),
  briefing_time: z.string().regex(/^\d{2}:\d{2}$/, "expected HH:mm"),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Companion = z.infer<typeof companionSchema>;

export const companionUpdateSchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  avatar_url: z.string().max(2048).nullable().optional(),
  focus_areas: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  quiet_mode: z.boolean().optional(),
  briefing_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .optional(),
});
export type CompanionUpdate = z.infer<typeof companionUpdateSchema>;

export const loginSchema = z.object({ passcode: z.string().min(1).max(256) });
export type LoginRequest = z.infer<typeof loginSchema>;

export const bootstrapSchema = z.object({
  companion: companionSchema,
  needs_onboarding: z.boolean(),
  server_time: isoTimestampSchema,
});
export type Bootstrap = z.infer<typeof bootstrapSchema>;

/* ------------------------------------------------------------------ */
/* Time corridor                                                       */
/* ------------------------------------------------------------------ */

export const corridorAtomSchema = z.object({
  id: idSchema,
  root_id: idSchema.nullable(),
  content: z.string(),
  image_url: z.string().nullable(),
  reply_count: z.number().int().nonnegative(),
  is_handoff_linked: z.boolean(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type CorridorAtom = z.infer<typeof corridorAtomSchema>;

export const corridorThreadSchema = z.object({
  root: corridorAtomSchema,
  replies: z.array(corridorAtomSchema),
});
export type CorridorThread = z.infer<typeof corridorThreadSchema>;

export const createAtomSchema = z
  .object({
    content: z.string().trim().max(20_000).optional(),
    image_r2_key: z.string().min(1).max(512).optional(),
    client_event_id: clientEventIdSchema.optional(),
  })
  .refine((v) => Boolean(v.content?.trim() || v.image_r2_key), {
    message: "content or image is required",
  });
export type CreateAtomRequest = z.infer<typeof createAtomSchema>;

export const updateAtomSchema = z.object({ content: nonEmptyTextSchema });
export type UpdateAtomRequest = z.infer<typeof updateAtomSchema>;

export const corridorListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  cursor: isoTimestampSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type CorridorListQuery = z.infer<typeof corridorListQuerySchema>;

export const corridorListResponseSchema = z.object({
  items: z.array(corridorAtomSchema),
  next_cursor: isoTimestampSchema.nullable(),
});
export type CorridorListResponse = z.infer<typeof corridorListResponseSchema>;

/* ------------------------------------------------------------------ */
/* Outbox cards                                                        */
/* ------------------------------------------------------------------ */

export const outboxTargetChannelSchema = z.union([
  z.literal("chat"),
  z.string().regex(/^task:[A-Za-z0-9_-]+$/),
]);
export type OutboxTargetChannel = z.infer<typeof outboxTargetChannelSchema>;

export const editableFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(["text", "textarea", "datetime"]),
  value: z.string(),
});
export type EditableField = z.infer<typeof editableFieldSchema>;

export const outboxCardBaseSchema = z.object({
  id: idSchema,
  target_channel: outboxTargetChannelSchema,
  created_at: isoTimestampSchema,
  dispatch_status: z.enum(["pending", "sent"]),
});

export const textBubblePayloadSchema = z.object({
  markdown: z.string(),
  source_thread_ids: z.array(idSchema).optional(),
  updated_memory_paths: z.array(z.string()).optional(),
});
export type TextBubblePayload = z.infer<typeof textBubblePayloadSchema>;

export const textBubbleCardSchema = outboxCardBaseSchema.extend({
  render_type: z.literal("text_bubble"),
  payload: textBubblePayloadSchema,
});

export const taskPortalPayloadSchema = z.object({
  task_id: idSchema,
  title: z.string(),
  status: taskStatusSchema,
  summary: z.string(),
});
export type TaskPortalPayload = z.infer<typeof taskPortalPayloadSchema>;

export const taskPortalCardSchema = outboxCardBaseSchema.extend({
  render_type: z.literal("task_portal_card"),
  payload: taskPortalPayloadSchema,
});

export const deferApprovalPayloadSchema = z.object({
  approval_id: idSchema,
  workflow_id: z.string().nullable(),
  tool_name: z.string(),
  status: approvalStatusSchema,
  expires_at: isoTimestampSchema,
  editable_fields: z.array(editableFieldSchema),
});
export type DeferApprovalPayload = z.infer<typeof deferApprovalPayloadSchema>;

export const deferApprovalCardSchema = outboxCardBaseSchema.extend({
  render_type: z.literal("defer_approval_form"),
  payload: deferApprovalPayloadSchema,
});

export const briefingPayloadSchema = z.object({
  date: z.string(),
  highlights: z.array(z.string()),
  pending_reminders: z.array(z.object({ title: z.string(), suggested_prompt: z.string() })),
});
export type BriefingPayload = z.infer<typeof briefingPayloadSchema>;

export const briefingCardSchema = outboxCardBaseSchema.extend({
  render_type: z.literal("briefing_card"),
  payload: briefingPayloadSchema,
});

export const outboxCardSchema = z.discriminatedUnion("render_type", [
  textBubbleCardSchema,
  taskPortalCardSchema,
  deferApprovalCardSchema,
  briefingCardSchema,
]);
export type OutboxCard = z.infer<typeof outboxCardSchema>;
export type RenderType = OutboxCard["render_type"];

/* ------------------------------------------------------------------ */
/* Chat                                                                */
/* ------------------------------------------------------------------ */

export const userMessageSchema = z.object({
  id: idSchema,
  session_id: idSchema,
  content: z.string(),
  created_at: isoTimestampSchema,
});
export type UserMessage = z.infer<typeof userMessageSchema>;

export const chatHistoryResponseSchema = z.object({
  messages: z.array(outboxCardSchema),
  user_messages: z.array(userMessageSchema),
  next_cursor: isoTimestampSchema.nullable(),
});
export type ChatHistoryResponse = z.infer<typeof chatHistoryResponseSchema>;

export const chatSendSchema = z
  .object({
    text: z.string().trim().max(20_000).optional(),
    handoff_root_ids: z.array(idSchema).max(20).optional(),
    client_event_id: clientEventIdSchema.optional(),
  })
  .refine((v) => Boolean(v.text?.trim()) || Boolean(v.handoff_root_ids?.length), {
    message: "text or handoff_root_ids is required",
  });
export type ChatSendRequest = z.infer<typeof chatSendSchema>;

export const acceptedResponseSchema = z.object({
  accepted: z.literal(true),
  event_id: idSchema,
  session_id: idSchema,
});
export type AcceptedResponse = z.infer<typeof acceptedResponseSchema>;

export const approvalResolveSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  edited_params: z.record(z.string(), z.string()).optional(),
  client_event_id: clientEventIdSchema.optional(),
});
export type ApprovalResolveRequest = z.infer<typeof approvalResolveSchema>;

/* ------------------------------------------------------------------ */
/* Tasks & routines                                                    */
/* ------------------------------------------------------------------ */

export const taskSchema = z.object({
  id: idSchema,
  title: z.string(),
  status: taskStatusSchema,
  routine_id: idSchema.nullable(),
  summary: z.string(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Task = z.infer<typeof taskSchema>;

export const taskStepSchema = z.object({
  id: idSchema,
  step_name: z.string(),
  status: z.enum(["started", "done", "failed"]),
  detail: z.string(),
  created_at: isoTimestampSchema,
});
export type TaskStep = z.infer<typeof taskStepSchema>;

export const taskDetailSchema = z.object({
  task: taskSchema,
  steps: z.array(taskStepSchema),
  messages: z.array(outboxCardSchema),
  user_messages: z.array(userMessageSchema),
});
export type TaskDetail = z.infer<typeof taskDetailSchema>;

export const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(20_000),
  client_event_id: clientEventIdSchema.optional(),
});
export type CreateTaskRequest = z.infer<typeof createTaskSchema>;

export const taskReplySchema = z.object({
  text: nonEmptyTextSchema,
  client_event_id: clientEventIdSchema.optional(),
});
export type TaskReplyRequest = z.infer<typeof taskReplySchema>;

export const routineSchema = z.object({
  id: idSchema,
  title: z.string(),
  prompt: z.string(),
  cron_expr: z.string(),
  enabled: z.boolean(),
  next_run_at: isoTimestampSchema.nullable(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Routine = z.infer<typeof routineSchema>;

export const routineCreateSchema = z.object({
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(20_000),
  cron_expr: z.string().trim().min(1).max(120),
});
export type RoutineCreateRequest = z.infer<typeof routineCreateSchema>;

export const routineUpdateSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(20_000).optional(),
  cron_expr: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
});
export type RoutineUpdateRequest = z.infer<typeof routineUpdateSchema>;

/* ------------------------------------------------------------------ */
/* Memory                                                              */
/* ------------------------------------------------------------------ */

export const memoryFileSummarySchema = z.object({
  path: z.string(),
  title: z.string(),
  updated_at: isoTimestampSchema,
});
export type MemoryFileSummary = z.infer<typeof memoryFileSummarySchema>;

export const memoryFolderSchema = z.object({
  name: z.string(),
  files: z.array(memoryFileSummarySchema),
});
export type MemoryFolder = z.infer<typeof memoryFolderSchema>;

export const memoryTreeSchema = z.object({
  core_index_path: z.literal("MEMORY.md"),
  folders: z.array(memoryFolderSchema),
});
export type MemoryTree = z.infer<typeof memoryTreeSchema>;

export const memoryRevisionSchema = z.object({
  id: idSchema,
  prev_md: z.string().nullable(),
  next_md: z.string().nullable(),
  source_run_id: idSchema.nullable(),
  created_at: isoTimestampSchema,
});
export type MemoryRevision = z.infer<typeof memoryRevisionSchema>;

export const memoryFileSchema = z.object({
  path: z.string(),
  folder: z.string(),
  title: z.string(),
  content_md: z.string(),
  version: z.number().int().positive(),
  updated_by: z.string(),
  updated_at: isoTimestampSchema,
  revisions: z.array(memoryRevisionSchema),
});
export type MemoryFile = z.infer<typeof memoryFileSchema>;

/**
 * Result of a memory write. `conflict` means the file changed after the writer
 * last read it, so the write was refused instead of overwriting newer content.
 * `expected_version: null` means the writer had no baseline at all.
 */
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
  content_md: z.string().max(200_000),
  expected_version: z.number().int().positive(),
});
export type MemorySaveRequest = z.infer<typeof memorySaveSchema>;

/* ------------------------------------------------------------------ */
/* Inspector                                                           */
/* ------------------------------------------------------------------ */

export const inboxEventSchema = z.object({
  id: idSchema,
  target_session_id: idSchema,
  event_type: z.string(),
  status: z.enum(["pending", "processing", "done", "dropped", "failed"]),
  attempts: z.number().int().nonnegative(),
  payload: z.unknown(),
  created_at: isoTimestampSchema,
});
export type InboxEvent = z.infer<typeof inboxEventSchema>;

export const timerRecordSchema = z.object({
  id: idSchema,
  kind: z.enum(["follow_up", "schedule"]),
  session_id: idSchema.nullable(),
  routine_id: idSchema.nullable(),
  due_at: isoTimestampSchema,
  status: z.enum(["pending", "done", "cancelled"]),
  note: z.string().nullable(),
});
export type TimerRecord = z.infer<typeof timerRecordSchema>;

export const approvalSummarySchema = z.object({
  id: idSchema,
  session_id: idSchema,
  session_kind: sessionKindSchema.nullable(),
  tool_name: z.string(),
  status: approvalStatusSchema,
  expires_at: isoTimestampSchema,
  created_at: isoTimestampSchema,
});
export type ApprovalSummary = z.infer<typeof approvalSummarySchema>;

export const runTraceSchema = z.object({
  id: idSchema,
  session_id: idSchema,
  trigger_source: z.string(),
  batched_event_count: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative(),
  tokens_used: z.number().int().nonnegative(),
  outcome: runOutcomeSchema,
  created_at: isoTimestampSchema,
});
export type RunTrace = z.infer<typeof runTraceSchema>;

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

export const inspectorOverviewSchema = z.object({
  inbox_recent: z.array(inboxEventSchema),
  active_timers: z.array(timerRecordSchema),
  outbox_recent: z.array(outboxCardSchema),
  pending_approvals: z.array(approvalSummarySchema),
  run_traces: z.array(runTraceSchema),
  latest_dreaming_diffs: z.array(dreamingDiffSchema),
  stats: z.object({
    pending_events: z.number().int().nonnegative(),
    pending_outbox: z.number().int().nonnegative(),
    pending_approvals: z.number().int().nonnegative(),
    active_tasks: z.number().int().nonnegative(),
    memory_files: z.number().int().nonnegative(),
  }),
});
export type InspectorOverview = z.infer<typeof inspectorOverviewSchema>;

/* ------------------------------------------------------------------ */
/* Realtime frames (WSS /ws)                                           */
/* ------------------------------------------------------------------ */

export const wsFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("chat.stream_delta"),
    run_id: idSchema,
    delta_text: z.string(),
  }),
  z.object({ type: z.literal("outbox.message"), message: outboxCardSchema }),
  z.object({
    type: z.literal("task.status_update"),
    task_id: idSchema,
    status: taskStatusSchema,
    latest_step: z.string().optional(),
  }),
  z.object({
    type: z.literal("dreaming.completed"),
    run_id: idSchema,
    changed_files_count: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal("ping") }),
]);
export type WsFrame = z.infer<typeof wsFrameSchema>;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
