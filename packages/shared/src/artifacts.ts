import { z } from "zod";
import { idSchema, isoTimestampSchema } from "./primitives";

/* ------------------------------------------------------------------ */
/* Artifacts (显式原子交付产出物)                                      */
/* ------------------------------------------------------------------ */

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
