import { ApiError } from "../lib/errors";
import { createLogger, redactValue } from "../lib/logger";

export const MOMENT_MEDIA_KEY_PATTERN =
  /^moments\/owner\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpg|webp|gif|webm|m4a|mp3|ogg|wav|pdf|txt|md|csv|json|zip|docx|xlsx|pptx|doc|xls|ppt)$/;

const MOMENT_INLINE_EXT_PATTERN = /\.(?:png|jpg|webp|gif|webm|m4a|mp3|ogg|wav)$/;

export const IMPORT_KEY_PATTERN =
  /^media\/owner\/imports\/[0-9a-f-]{36}\.(?:md|txt|pdf|docx|png|jpe?g|webp|gif)$/;

export const ARTIFACT_KEY_PATTERN = /^artifacts\/[A-Za-z0-9_-]+\/v[1-9]\d*$/;

export const MAX_MOMENT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_MOMENT_AUDIO_BYTES = 20 * 1024 * 1024;
export const MAX_MOMENT_FILE_BYTES = 20 * 1024 * 1024;

export type MomentUploadSpec = {
  kind: "image" | "audio" | "file";
  ext: string;
  mimeType: string;
  maxBytes: number;
};

const MOMENT_MIME_ALLOWLIST = new Map<string, Omit<MomentUploadSpec, "mimeType">>([
  // Images (max 10MB)
  ["image/png", { kind: "image", ext: "png", maxBytes: MAX_MOMENT_IMAGE_BYTES }],
  ["image/jpeg", { kind: "image", ext: "jpg", maxBytes: MAX_MOMENT_IMAGE_BYTES }],
  ["image/webp", { kind: "image", ext: "webp", maxBytes: MAX_MOMENT_IMAGE_BYTES }],
  ["image/gif", { kind: "image", ext: "gif", maxBytes: MAX_MOMENT_IMAGE_BYTES }],
  // Audio (max 20MB)
  ["audio/webm", { kind: "audio", ext: "webm", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  ["audio/mp4", { kind: "audio", ext: "m4a", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  ["audio/x-m4a", { kind: "audio", ext: "m4a", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  ["audio/m4a", { kind: "audio", ext: "m4a", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  ["audio/mpeg", { kind: "audio", ext: "mp3", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  ["audio/ogg", { kind: "audio", ext: "ogg", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  ["audio/wav", { kind: "audio", ext: "wav", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  ["audio/x-wav", { kind: "audio", ext: "wav", maxBytes: MAX_MOMENT_AUDIO_BYTES }],
  // Files (max 20MB)
  ["application/pdf", { kind: "file", ext: "pdf", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["text/plain", { kind: "file", ext: "txt", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["text/markdown", { kind: "file", ext: "md", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["text/csv", { kind: "file", ext: "csv", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["application/json", { kind: "file", ext: "json", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["application/zip", { kind: "file", ext: "zip", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["application/x-zip-compressed", { kind: "file", ext: "zip", maxBytes: MAX_MOMENT_FILE_BYTES }],
  [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    { kind: "file", ext: "docx", maxBytes: MAX_MOMENT_FILE_BYTES },
  ],
  [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    { kind: "file", ext: "xlsx", maxBytes: MAX_MOMENT_FILE_BYTES },
  ],
  [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    { kind: "file", ext: "pptx", maxBytes: MAX_MOMENT_FILE_BYTES },
  ],
  ["application/msword", { kind: "file", ext: "doc", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["application/vnd.ms-excel", { kind: "file", ext: "xls", maxBytes: MAX_MOMENT_FILE_BYTES }],
  ["application/vnd.ms-powerpoint", { kind: "file", ext: "ppt", maxBytes: MAX_MOMENT_FILE_BYTES }],
]);

const REJECTED_EXTENSIONS = new Set([
  "html",
  "htm",
  "xhtml",
  "svg",
  "js",
  "mjs",
  "cjs",
  "ts",
  "sh",
  "bat",
  "cmd",
  "exe",
  "dll",
  "msi",
  "php",
  "py",
]);

export function classifyMomentUpload(
  rawMimeType: string,
  filename?: string,
): MomentUploadSpec | null {
  const baseMime = (rawMimeType.split(";")[0] ?? "").trim().toLowerCase();
  const extMatch = filename ? /\.([a-zA-Z0-9]+)$/.exec(filename.trim()) : null;
  const fileExt = extMatch?.[1]?.toLowerCase() ?? "";

  if (fileExt && REJECTED_EXTENSIONS.has(fileExt)) return null;
  if (
    baseMime === "text/html" ||
    baseMime === "application/xhtml+xml" ||
    baseMime === "image/svg+xml" ||
    baseMime.startsWith("video/") ||
    baseMime.includes("javascript") ||
    baseMime.includes("ecmascript") ||
    baseMime === "application/x-msdownload" ||
    baseMime === "application/x-executable" ||
    baseMime === "application/x-sh"
  ) {
    return null;
  }

  const matched = MOMENT_MIME_ALLOWLIST.get(baseMime);
  if (matched) {
    // Allow .md files uploaded as text/plain to keep .md extension
    if (baseMime === "text/plain" && fileExt === "md") {
      return { kind: "file", ext: "md", mimeType: "text/markdown", maxBytes: matched.maxBytes };
    }
    return { kind: matched.kind, ext: matched.ext, mimeType: baseMime, maxBytes: matched.maxBytes };
  }

  // Some browsers send empty mime type for .md / .csv files.
  if (!baseMime) {
    if (fileExt === "md") {
      return {
        kind: "file",
        ext: "md",
        mimeType: "text/markdown",
        maxBytes: MAX_MOMENT_FILE_BYTES,
      };
    }
    if (fileExt === "csv") {
      return { kind: "file", ext: "csv", mimeType: "text/csv", maxBytes: MAX_MOMENT_FILE_BYTES };
    }
  }

  return null;
}

export function isValidMomentMediaKey(key: string): boolean {
  return MOMENT_MEDIA_KEY_PATTERN.test(key);
}

export function isInlineMomentMediaKey(key: string): boolean {
  return MOMENT_MEDIA_KEY_PATTERN.test(key) && MOMENT_INLINE_EXT_PATTERN.test(key);
}

export interface MediaStore {
  put(
    key: string,
    body: ReadableStream | ArrayBuffer | Uint8Array | string,
    contentType: string,
  ): Promise<void>;
  get(key: string): Promise<{ body: ReadableStream; contentType: string; etag: string } | null>;
  head(key: string): Promise<{ contentType: string | null } | null>;
  delete(key: string): Promise<void>;
}

const logR2Failure = (op: string, key: string, startMs: number, error: unknown): never => {
  createLogger({ correlationId: `r2_${crypto.randomUUID()}` }).error("r2.operation_failed", {
    durationMs: Date.now() - startMs,
    errorCategory: "storage_r2",
    errorCode: "R2_UNAVAILABLE",
    detail: `r2_${op}_failed`,
    meta: { op, key, error: redactValue(error) },
  });
  throw new ApiError(503, "R2_UNAVAILABLE", "对象存储暂时不可用");
};

export const r2MediaStore = (bucket: R2Bucket): MediaStore => ({
  async put(key, body, contentType) {
    const start = Date.now();
    try {
      await bucket.put(key, body, { httpMetadata: { contentType } });
    } catch (error) {
      logR2Failure("put", key, start, error);
    }
  },
  async get(key) {
    const start = Date.now();
    try {
      const object = await bucket.get(key);
      return (
        object && {
          body: object.body,
          contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
          etag: object.httpEtag,
        }
      );
    } catch (error) {
      return logR2Failure("get", key, start, error);
    }
  },
  async head(key) {
    const start = Date.now();
    try {
      const head = await bucket.head(key);
      return head ? { contentType: head.httpMetadata?.contentType ?? null } : null;
    } catch (error) {
      return logR2Failure("head", key, start, error);
    }
  },
  async delete(key) {
    const start = Date.now();
    try {
      await bucket.delete(key);
    } catch (error) {
      logR2Failure("delete", key, start, error);
    }
  },
});
