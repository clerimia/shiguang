import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export const idSchema = z.string().min(1).max(128);
export const isoTimestampSchema = z.string().min(1);
export const nonEmptyTextSchema = z.string().trim().min(1).max(20_000);
export const clientEventIdSchema = z.string().min(8).max(128);

/**
 * A session is where the agent loop runs. `main_chat` is the conversation,
 * `task` is one unit of delegated work (a background task or a routine run),
 * `routine_setup` is the throwaway conversation used to design a routine,
 * `dreaming` is the nightly memory consolidation.
 */
export const sessionKindSchema = z.enum(["main_chat", "task", "routine_setup", "dreaming"]);
export type SessionKind = z.infer<typeof sessionKindSchema>;

/** Delivery result of a run: did the run talk to the user, or not. */
export const runOutcomeSchema = z.enum(["sent", "silent", "deferred", "failed"]);
export type RunOutcome = z.infer<typeof runOutcomeSchema>;

/** Quality of the work a run produced. Orthogonal to `runOutcome`. */
export const productionKindSchema = z.enum(["success", "partial", "degraded", "failed"]);
export type ProductionKind = z.infer<typeof productionKindSchema>;

/** What triggered a run. */
export const triggerTypeSchema = z.enum([
  "user_message",
  "corridor_handoff",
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

export const memberIdSchema = z.string().regex(/^u_[A-Za-z0-9_-]{21}$/);
export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const authConfigSchema = z.object({
  auth_mode: z.enum(["passcode", "email_otp"]),
  household_name: z.string(),
  has_session_cookie: z.boolean().optional(),
});
export type AuthConfig = z.infer<typeof authConfigSchema>;
export const emailStartSchema = z.object({ email: emailSchema });
export const emailVerifySchema = emailStartSchema.extend({ code: z.string().regex(/^\d{6}$/) });
export const loginResponseSchema = z.object({
  user: z.object({ id: memberIdSchema }),
  needs_onboarding: z.boolean(),
});
export type LoginResponse = z.infer<typeof loginResponseSchema>;

export const memberSchema = z.object({
  id: memberIdSchema,
  email: emailSchema,
  display_name: z.string().trim().min(1).max(40),
  role: z.enum(["admin", "member"]),
  ui_density: z.enum(["standard", "simple"]),
  font_scale: z.enum(["normal", "large"]),
  care_visible: z.boolean(),
  allow_external_tools: z.boolean(),
  daily_token_limit: z.number().int().nonnegative().nullable(),
  status: z.enum(["invited", "active", "disabled"]),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Member = z.infer<typeof memberSchema>;
const presentation = memberSchema
  .pick({
    display_name: true,
    ui_density: true,
    font_scale: true,
    daily_token_limit: true,
  })
  .partial();
export const inviteMemberSchema = presentation.extend({ email: emailSchema }).strict();
export type InviteMemberRequest = z.infer<typeof inviteMemberSchema>;
export const updateMemberSchema = presentation
  .extend({
    status: z.enum(["active", "disabled"]).optional(),
  })
  .strict();
export type UpdateMemberRequest = z.infer<typeof updateMemberSchema>;
export const preferencesSchema = memberSchema
  .pick({ care_visible: true, font_scale: true, display_name: true })
  .partial()
  .strict();
export type MemberPreferences = z.infer<typeof preferencesSchema>;
export const onboardingCompleteSchema = companionUpdateSchema
  .pick({ focus_areas: true, quiet_mode: true })
  .extend({
    user_display_name: memberSchema.shape.display_name.optional(),
    companion_name: companionUpdateSchema.shape.name.unwrap(),
    briefing_time: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
  })
  .strict();
export type OnboardingCompleteRequest = z.infer<typeof onboardingCompleteSchema>;
export const successResponseSchema = z.object({ ok: z.literal(true) });
export type SuccessResponse = z.infer<typeof successResponseSchema>;

export const membersResponseSchema = z.object({ members: z.array(memberSchema) });
export type MembersResponse = z.infer<typeof membersResponseSchema>;
export const inviteResponseSchema = z.object({ member: memberSchema, invite_url: z.string() });
export type InviteResponse = z.infer<typeof inviteResponseSchema>;

export const bootstrapSchema = z.object({
  deployment_mode: z.enum(["solo", "household"]),
  me: memberSchema,
  members: z.array(memberSchema).optional(),
  care_admin_name: z.string().optional(),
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
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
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
/* Message parts                                                       */
/* ------------------------------------------------------------------ */

export const editableFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(["text", "textarea", "datetime"]),
  value: z.string(),
});
export type EditableField = z.infer<typeof editableFieldSchema>;

export const textPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
  source_thread_ids: z.array(idSchema).optional(),
});
export type TextPart = z.infer<typeof textPartSchema>;

export const taskStatusPartSchema = z.object({
  type: z.literal("task_status"),
  attachment: z.object({ name: z.string(), path: z.string() }).optional(),
  task_id: idSchema,
  title: z.string(),
  status: taskStatusSchema,
  summary: z.string(),
});
export type TaskStatusPart = z.infer<typeof taskStatusPartSchema>;

export const approvalRequestPartSchema = z.object({
  type: z.literal("approval_request"),
  approval_id: idSchema,
  workflow_id: z.string().nullable(),
  tool_name: z.string(),
  status: approvalStatusSchema,
  expires_at: isoTimestampSchema,
  editable_fields: z.array(editableFieldSchema),
});
export type ApprovalRequestPart = z.infer<typeof approvalRequestPartSchema>;

export const briefingPayloadSchema = z.object({
  date: z.string(),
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
});
export type QuestionPart = z.infer<typeof questionPartSchema>;

const KNOWN_PART_TYPES = [
  "text",
  "task_status",
  "approval_request",
  "briefing",
  "memory_update",
  "question",
] as const;

const partUnion = z.discriminatedUnion("type", [
  textPartSchema,
  taskStatusPartSchema,
  approvalRequestPartSchema,
  briefingPartSchema,
  memoryUpdatePartSchema,
  questionPartSchema,
]);

/**
 * One run produces one user-visible message made of several parts. The part
 * type is the discriminant a renderer dispatches on; an unknown part type
 * degrades to plain text instead of breaking the message.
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
/* Message lineage                                                     */
/* ------------------------------------------------------------------ */

/**
 * Where a message came from. `turn_id` groups everything derived from one
 * user request, `origin_message_id` points back at the message that started
 * the turn, and `is_final` marks the production that ended a run.
 */
export const messageLineageSchema = z.object({
  turn_id: idSchema,
  trigger_type: triggerTypeSchema,
  trigger_source: triggerSourceSchema,
  origin_message_id: idSchema.nullable(),
  is_final: z.boolean(),
});
export type MessageLineage = z.infer<typeof messageLineageSchema>;

/* ------------------------------------------------------------------ */
/* Outbox messages                                                     */
/* ------------------------------------------------------------------ */

export const outboxTargetChannelSchema = z.union([
  z.literal("chat"),
  z.string().regex(/^task:[A-Za-z0-9_-]+$/),
  z.string().regex(/^setup:[A-Za-z0-9_-]+$/),
]);
export type OutboxTargetChannel = z.infer<typeof outboxTargetChannelSchema>;

export const outboxMessageSchema = z.object({
  id: idSchema,
  target_channel: outboxTargetChannelSchema,
  parts: z.array(messagePartSchema),
  lineage: messageLineageSchema,
  notified: z.boolean(),
  dispatch_status: z.enum(["pending", "sent"]),
  created_at: isoTimestampSchema,
});
export type OutboxMessage = z.infer<typeof outboxMessageSchema>;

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
/* Chat                                                                */
/* ------------------------------------------------------------------ */

export const userMessageSchema = z.object({
  id: idSchema,
  session_id: idSchema,
  content: z.string(),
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

/** How a unit of work came to exist. */
export const taskSourceSchema = z.enum([
  "user_request",
  "agent_delegation",
  "routine_schedule",
  "follow_up_timer",
]);
export type TaskSource = z.infer<typeof taskSourceSchema>;

/** The structured result a run produced. */
export const runConclusionSchema = z.object({
  kind: productionKindSchema,
  summary: z.string(),
  user_facing_message: z.string().optional(),
});
export type RunConclusion = z.infer<typeof runConclusionSchema>;

export const taskSchema = z.object({
  id: idSchema,
  title: z.string(),
  status: taskStatusSchema,
  source: taskSourceSchema,
  routine_id: idSchema.nullable(),
  conclusion: runConclusionSchema.nullable(),
  turn_id: idSchema.nullable(),
  origin_message_id: idSchema.nullable(),
  has_unseen_result: z.boolean(),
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
  messages: z.array(outboxMessageSchema),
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

export const taskListQuerySchema = z.object({
  status: taskStatusSchema.optional(),
  source: taskSourceSchema.optional(),
});
export type TaskListQuery = z.infer<typeof taskListQuerySchema>;

export const routineStatusSchema = z.enum(["active", "paused", "ended"]);
export type RoutineStatus = z.infer<typeof routineStatusSchema>;

export const routineSchema = z.object({
  id: idSchema,
  title: z.string(),
  prompt: z.string(),
  times: z.array(z.string()),
  crons: z.array(z.string()),
  timezone: z.string(),
  status: routineStatusSchema,
  once: z.boolean(),
  next_run_at: isoTimestampSchema.nullable(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type Routine = z.infer<typeof routineSchema>;

export const routineRunSchema = z.object({
  task_id: idSchema,
  title: z.string(),
  status: taskStatusSchema,
  summary: z.string(),
  has_unseen_result: z.boolean(),
  started_at: isoTimestampSchema,
});
export type RoutineRun = z.infer<typeof routineRunSchema>;

export const routineDetailSchema = z.object({
  routine: routineSchema,
  runs: z.array(routineRunSchema),
});
export type RoutineDetail = z.infer<typeof routineDetailSchema>;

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
  status: routineStatusSchema.optional(),
});
export type RoutineUpdateRequest = z.infer<typeof routineUpdateSchema>;

/* ------------------------------------------------------------------ */
/* Routine setup session                                               */
/* ------------------------------------------------------------------ */

export const routineSetupStartSchema = z.object({
  request: z.string().trim().min(1).max(20_000),
});
export type RoutineSetupStartRequest = z.infer<typeof routineSetupStartSchema>;

export const routineSetupReplySchema = z.object({
  text: nonEmptyTextSchema,
  client_event_id: clientEventIdSchema.optional(),
});
export type RoutineSetupReplyRequest = z.infer<typeof routineSetupReplySchema>;

export const routineSetupSessionSchema = z.object({
  id: idSchema,
  title: z.string(),
  status: taskStatusSchema,
  created_at: isoTimestampSchema,
});
export type RoutineSetupSession = z.infer<typeof routineSetupSessionSchema>;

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

export const toolSetSchema = z.enum([
  "conversation",
  "task",
  "routine",
  "dreaming",
  "routine_setup",
]);
export type ToolSet = z.infer<typeof toolSetSchema>;

/**
 * The four dimensions of a run: which model, which tools, which context
 * baseline, which cost budget. They are independent on purpose — a routine
 * setup conversation uses the conversation model but the routine tools.
 */
export const executionProfileSchema = z.object({
  model_tier: modelTierSchema,
  cost_tier: costTierSchema,
  context_baseline: contextBaselineSchema,
  tool_set: toolSetSchema,
});
export type ExecutionProfile = z.infer<typeof executionProfileSchema>;

/** The only knobs the user gets: capability and budget, never behaviour rules. */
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
/* Memory                                                              */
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
    (name) => !name.includes("..") && !/^(instructions|memory\.md|profile\.md)$/i.test(name),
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

/** Who wrote the current content of a memory file. */
export const memorySourceSchema = z.object({
  actor: z.string(),
  run_id: idSchema.nullable(),
  at: isoTimestampSchema,
});
export type MemorySource = z.infer<typeof memorySourceSchema>;

/** A run that pulled this memory file into its context. */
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
  expected_version: z.number().int().nonnegative(),
});
export type MemorySaveRequest = z.infer<typeof memorySaveSchema>;

/* ------------------------------------------------------------------ */
/* Inspector                                                           */
/* ------------------------------------------------------------------ */

export const modelProbeResponseSchema = z.object({
  status: z.enum(["healthy", "automatic", "cooldown", "daily_limit", "failed", "recovered"]),
});
export type ModelProbeResponse = z.infer<typeof modelProbeResponseSchema>;

export const modelProviderSchema = z.enum(["anthropic", "openai", "openai_compatible", "mock"]);
export type ModelProvider = z.infer<typeof modelProviderSchema>;
const apiKeySchema = z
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
const baseUrlSchema = z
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

export const modelConfigUpdateSchema = z
  .object({
    provider: modelProviderSchema.nullable().optional(),
    base_url: baseUrlSchema.optional(),
    model: z.string().trim().max(256).optional(),
    api_key: apiKeySchema,
    daily_token_budget: budgetSchema.optional(),
  })
  .strict();
export type ModelConfigUpdate = z.infer<typeof modelConfigUpdateSchema>;
export const modelConfigSchema = keyStatusSchema.extend({
  provider: modelProviderSchema,
  base_url: z.string(),
  model: z.string(),
  daily_token_budget: budgetSchema,
});
export type ModelConfig = z.infer<typeof modelConfigSchema>;

const searchUpdateSchema = z
  .object({ api_key: apiKeySchema, enabled: z.boolean().optional() })
  .strict();
const emailUpdateSchema = searchUpdateSchema.extend({
  from_email: z.union([z.string().trim().max(320).email(), z.literal("")]).optional(),
});
export const connectorsConfigUpdateSchema = z
  .object({
    email: emailUpdateSchema.optional(),
    search: searchUpdateSchema.optional(),
  })
  .strict();
export type ConnectorsConfigUpdate = z.infer<typeof connectorsConfigUpdateSchema>;
const connectorStatusSchema = keyStatusSchema.extend({
  enabled: z.boolean(),
  error: z.literal("SECRET_DECRYPT_FAILED").optional(),
});
export const connectorsConfigSchema = z.object({
  email: connectorStatusSchema.extend({ from_email: z.string() }),
  search: connectorStatusSchema,
});
export type ConnectorsConfig = z.infer<typeof connectorsConfigSchema>;
export const connectorTestSchema = z.discriminatedUnion("connector", [
  emailUpdateSchema.extend({ connector: z.literal("email") }),
  searchUpdateSchema.extend({ connector: z.literal("search") }),
]);
export type ConnectorTest = z.infer<typeof connectorTestSchema>;
export const connectionTestResponseSchema = z.object({
  ok: z.boolean(),
  latency_ms: z.number().int().nonnegative(),
  error: z.string().optional(),
});
export const modelTestResponseSchema = connectionTestResponseSchema.extend({ model: z.string() });
export type ConnectionTestResponse = z.infer<typeof connectionTestResponseSchema>;
export type ModelTestResponse = z.infer<typeof modelTestResponseSchema>;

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
  outbox_recent: z.array(outboxMessageSchema),
  pending_approvals: z.array(approvalSummarySchema),
  run_traces: z.array(runTraceSchema),
  latest_dreaming_diffs: z.array(dreamingDiffSchema),
  sleeping_tasks: z.array(inspectorRuntimeTaskSchema).optional(),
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
  z.object({ type: z.literal("outbox.message"), message: outboxMessageSchema }),
  z.object({ type: z.literal("message.created"), message: outboxMessageSchema }),
  z.object({ type: z.literal("approval.created"), message: outboxMessageSchema }),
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
/* Daily briefings & companion diaries                                 */
/* ------------------------------------------------------------------ */

export const dateKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
export type DateKey = z.infer<typeof dateKeySchema>;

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
  preference: z.string(),
  items: z.array(dailyBriefingSchema),
});
export type BriefingListResponse = z.infer<typeof briefingListResponseSchema>;

export const briefingPreferenceUpdateSchema = z.object({
  preference: z.string().trim().max(2000),
});
export type BriefingPreferenceUpdateRequest = z.infer<typeof briefingPreferenceUpdateSchema>;

export const briefingGenerateRequestSchema = z.object({
  date: dateKeySchema.optional(),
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
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
