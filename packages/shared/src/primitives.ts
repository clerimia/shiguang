import { z } from "zod";

// 内部共享的基础校验原语，避免领域子路径与总契约之间产生循环依赖。
export const idSchema = z.string().min(1).max(128);
export const isoTimestampSchema = z.string().min(1);
export const clientEventIdSchema = z.string().min(8).max(128);
export const nonEmptyTextSchema = z.string().trim().min(1).max(20_000);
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

export const approvalStatusSchema = z.enum(["pending", "approved", "rejected", "expired"]);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const briefingPeriodSchema = z.enum(["morning", "evening"]);
export type BriefingPeriod = z.infer<typeof briefingPeriodSchema>;

export const fontScaleSchema = z.enum(["normal", "large"]);
export type FontScale = z.infer<typeof fontScaleSchema>;

export const memoryContentSchema = z.string().max(200_000);

export const successResponseSchema = z.object({ ok: z.literal(true) });
export type SuccessResponse = z.infer<typeof successResponseSchema>;
