import { z } from "zod";
import {
  briefingPeriodSchema,
  dateKeySchema,
  isoTimestampSchema,
  type BriefingPeriod,
  type DateKey,
} from "./primitives";

export { briefingPeriodSchema, dateKeySchema, type BriefingPeriod, type DateKey };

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
