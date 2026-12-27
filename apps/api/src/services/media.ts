export const MOMENT_MEDIA_KEY_PATTERN =
  /^moments\/owner\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpg|webp|gif|webm|m4a|mp3|ogg|wav|pdf|txt|md|csv|json|zip|docx|xlsx|pptx|doc|xls|ppt)$/;

const MOMENT_INLINE_EXT_PATTERN = /\.(?:png|jpg|webp|gif|webm|m4a|mp3|ogg|wav)$/;

export const IMPORT_KEY_PATTERN =
  /^media\/owner\/imports\/[0-9a-f-]{36}\.(?:md|txt|pdf|docx|png|jpe?g|webp|gif)$/;

export const AVATAR_KEY_PATTERN = /^avatars\/owner\/[0-9a-f-]{36}\.(?:png|jpg|webp)$/;

export const SAFE_BITMAP_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export type SafeBitmapMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export function normalizeMime(rawMimeType: string): string {
  return (rawMimeType.split(";")[0] ?? "").trim().toLowerCase();
}

export function detectSafeBitmapMime(bytes: Uint8Array): SafeBitmapMime | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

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
  delete(key: string): Promise<void>;
}

export const r2MediaStore = (bucket: R2Bucket): MediaStore => ({
  async put(key, body, contentType) {
    await bucket.put(key, body, { httpMetadata: { contentType } });
  },
  async get(key) {
    const object = await bucket.get(key);
    return (
      object && {
        body: object.body,
        contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
        etag: object.httpEtag,
      }
    );
  },
  async delete(key) {
    await bucket.delete(key);
  },
});
