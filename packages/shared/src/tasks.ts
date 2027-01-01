import { z } from "zod";
import { artifactRefsSchema, artifactRevisionSummarySchema } from "./artifacts";
import { outboxMessageSchema, userMessageSchema } from "./chat";
import {
  channelSchema,
  clientEventIdSchema,
  idSchema,
  isoTimestampSchema,
  nonEmptyTextSchema,
  productionKindSchema,
  taskStatusSchema,
  triggerSourceSchema,
  triggerTypeSchema,
  type Channel,
  type ProductionKind,
  type TaskStatus,
  type TriggerSource,
  type TriggerType,
} from "./primitives";

export {
  channelSchema,
  productionKindSchema,
  taskStatusSchema,
  triggerSourceSchema,
  triggerTypeSchema,
  type Channel,
  type ProductionKind,
  type TaskStatus,
  type TriggerSource,
  type TriggerType,
};

// A send has a bounded input. A run can publish more versions than it received.
const inputArtifactRefsSchema = artifactRefsSchema.max(20);

/* ------------------------------------------------------------------ */
/* Unified Tasks & TaskRuns (one-off + scheduled Routine)              */
/* ------------------------------------------------------------------ */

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
