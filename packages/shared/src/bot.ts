import { z } from "zod";
import {
  fontScaleSchema,
  isoTimestampSchema,
  memoryContentSchema,
  timeOfDaySchema,
  type FontScale,
  type TimeOfDay,
} from "./primitives";

export { fontScaleSchema, timeOfDaySchema, type FontScale, type TimeOfDay };

/* ------------------------------------------------------------------ */
/* Bot, single-user owner profile & auth                               */
/* ------------------------------------------------------------------ */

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

export const initialProfileSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("initialize"),
    expected_version: z.int().positive(),
    content_md: memoryContentSchema,
  }),
  z.strictObject({ mode: z.literal("preserve") }),
]);
export type InitialProfile = z.infer<typeof initialProfileSchema>;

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
