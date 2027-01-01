import { z } from "zod";
import {
  artifactRefSchema,
  artifactRefsSchema,
  artifactTypeSchema,
  artifactVersionSchema,
} from "./artifacts";
import { machineRiskLevelSchema } from "./machine";
import {
  approvalStatusSchema,
  briefingPeriodSchema,
  channelSchema,
  clientEventIdSchema,
  idSchema,
  isoTimestampSchema,
  sessionKindSchema,
  taskStatusSchema,
  triggerSourceSchema,
  triggerTypeSchema,
  type ApprovalStatus,
  type Channel,
  type TaskStatus,
  type TriggerSource,
  type TriggerType,
} from "./primitives";

export {
  approvalStatusSchema,
  channelSchema,
  taskStatusSchema,
  triggerSourceSchema,
  triggerTypeSchema,
  type ApprovalStatus,
  type Channel,
  type TaskStatus,
  type TriggerSource,
  type TriggerType,
};

export const riskLevelSchema = machineRiskLevelSchema;
export type RiskLevel = z.infer<typeof riskLevelSchema>;

// A send has a bounded input. A run can publish more versions than it received.
const inputArtifactRefsSchema = artifactRefsSchema.max(20);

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
