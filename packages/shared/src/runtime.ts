import { z } from "zod";
import { artifactSummarySchema } from "./artifacts";
import { approvalSummarySchema, outboxMessageSchema, userMessageSchema } from "./chat";
import { machineNodeStatusSchema } from "./machine";
import { dreamingDiffSchema } from "./memory";
import {
  approvalStatusSchema,
  briefingPeriodSchema,
  dateKeySchema,
  idSchema,
  isoTimestampSchema,
  productionKindSchema,
  runOutcomeSchema,
  taskStatusSchema,
} from "./primitives";
import { modelAvailabilitySchema, modelFailureReasonSchema, modelFailureSchema } from "./settings";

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
    ...modelFailureSchema.partial().shape,
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
