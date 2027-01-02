import { z } from "zod";
import { idSchema, isoTimestampSchema, memoryContentSchema } from "./primitives";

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
