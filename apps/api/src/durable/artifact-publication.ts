import {
  MACHINE_MAX_ARTIFACT_BYTES,
  newId,
  type MachineReadArtifactBytesParams,
  type MachineReadArtifactBytesResult,
  type PublishArtifactInput,
  type WsFrame,
} from "@shiguang/shared";
import { ApiError, badRequest } from "../lib/errors";
import { sha256Hex } from "../lib/secrets";
import { detectSafeBitmapMime, normalizeMime } from "../services/media";
import {
  defaultMimeForType,
  isArtifactObjectReferenced,
  publishArtifactRecord,
} from "./repos/artifacts";
import type { SqliteDatabase } from "./sqlite";

/** Maximum UTF-8 byte length for inline text / web artifact revisions (1 MiB). */
export const MAX_TEXT_ARTIFACT_BYTES = 1_048_576;

const utf8Encoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

interface PublicationContext {
  db: SqliteDatabase;
  media: Pick<R2Bucket, "put" | "delete">;
  now: number;
  readMachine: (params: MachineReadArtifactBytesParams) => Promise<MachineReadArtifactBytesResult>;
  broadcast: (frame: Extract<WsFrame, { type: "artifact.published" }>) => Promise<boolean>;
}

const decodeBase64Strict = (encoded: string): Uint8Array => {
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    throw badRequest("设备返回的文件编码不合法");
  }
};

const isActiveOrImageMime = (mime: string): boolean => {
  const base = normalizeMime(mime);
  return (
    base.startsWith("image/") ||
    base === "text/html" ||
    base === "text/html-sandboxed" ||
    base === "application/xhtml+xml" ||
    base === "text/xml" ||
    base === "application/xml" ||
    base.endsWith("+xml") ||
    base.includes("javascript") ||
    base.includes("ecmascript") ||
    base === "text/vbscript"
  );
};

/** Verify real magic bytes for `file` uploads so forged MIME is safely stored as octet-stream. */
export const sanitizeFileArtifactMime = (
  claimedMime: string | undefined,
  bytes: Uint8Array,
): string => {
  const detectedBitmap = detectSafeBitmapMime(bytes);
  if (detectedBitmap) return detectedBitmap;
  const normalized = claimedMime ? normalizeMime(claimedMime) : "";
  if (!normalized || isActiveOrImageMime(normalized)) {
    return "application/octet-stream";
  }
  return normalized;
};

export async function publishArtifact(
  { db, media, now, readMachine, broadcast }: PublicationContext,
  input: PublishArtifactInput & { taskId?: string | null; runId?: string | null },
) {
  const hasContentText = input.content_text !== undefined;
  const hasSourcePath = Boolean(input.source_machine_path);
  if (hasContentText === hasSourcePath) {
    throw badRequest("content_text 与 source_machine_path 必须且只能提供其一");
  }

  const isRevision = input.artifact_id !== undefined;
  if (isRevision) {
    if (
      input.base_version === undefined ||
      input.expected_current_version === undefined ||
      !Number.isSafeInteger(input.base_version) ||
      input.base_version < 1 ||
      !Number.isSafeInteger(input.expected_current_version) ||
      input.expected_current_version < 1
    ) {
      throw badRequest("修订已有交付时必须提供 base_version 与 expected_current_version");
    }
  } else if (input.base_version !== undefined || input.expected_current_version !== undefined) {
    throw badRequest("新建交付不得提供 base_version 或 expected_current_version");
  }

  const targetId = input.artifact_id ?? newId("art");
  let contentText = hasContentText ? input.content_text! : null;
  let mimeType = input.mime_type?.trim() || defaultMimeForType(input.type);
  let sizeBytes = 0;
  let sha256: string | null = null;
  let r2Key: string | null = null;

  if (hasSourcePath) {
    const pulled = await readMachine({
      path: input.source_machine_path!,
      maxBytes: MACHINE_MAX_ARTIFACT_BYTES,
    });
    const bytes = decodeBase64Strict(pulled.contentBase64);
    if (bytes.byteLength > MACHINE_MAX_ARTIFACT_BYTES) {
      throw new ApiError(400, "ARTIFACT_TOO_LARGE", "设备文件超过 10 MiB 上限");
    }
    if (pulled.sizeBytes !== bytes.byteLength) {
      throw badRequest("设备文件字节数与声明不一致");
    }
    const actualSha256 = await sha256Hex(bytes);
    if (pulled.sha256 && pulled.sha256.trim().toLowerCase() !== actualSha256) {
      throw new ApiError(409, "SHA256_MISMATCH", "设备文件摘要校验失败");
    }
    const claimedMime = input.mime_type?.trim() || pulled.mimeType?.trim();

    if (input.type === "file") {
      mimeType = sanitizeFileArtifactMime(claimedMime, bytes);
      // The upload owns a unique key before SQLite assigns a version at commit time.
      r2Key = `artifacts/${targetId}/${newId("blob")}`;
      const uploaded = await media.put(r2Key, bytes, {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: mimeType },
      });
      if (!uploaded) throw new Error("产出物存储键已存在");
      sizeBytes = bytes.byteLength;
      sha256 = actualSha256;
    } else {
      mimeType = claimedMime || defaultMimeForType(input.type);
      try {
        contentText = utf8FatalDecoder.decode(bytes);
      } catch {
        throw badRequest("设备文件内容不是有效的 UTF-8 文本，请改用 file 类型上传");
      }
    }
  }

  if (contentText !== null) {
    const encoded = utf8Encoder.encode(contentText);
    if (encoded.byteLength > MAX_TEXT_ARTIFACT_BYTES) {
      throw new ApiError(
        400,
        "ARTIFACT_TOO_LARGE",
        "文本或网页交付 UTF-8 正文超过 1 MiB，请改用 file 类型上传，不要截断内容",
      );
    }
    if (input.type === "file") {
      mimeType = sanitizeFileArtifactMime(input.mime_type, encoded);
    }
    sizeBytes = encoded.byteLength;
    sha256 = await sha256Hex(encoded);
  }

  let published;
  try {
    published = await publishArtifactRecord(
      db,
      {
        ...(isRevision
          ? {
              artifactId: input.artifact_id!,
              baseVersion: input.base_version!,
              expectedCurrentVersion: input.expected_current_version!,
            }
          : { newArtifactId: targetId }),
        title: input.title,
        type: input.type,
        mimeType,
        language: input.language ?? null,
        summary: input.summary ?? "",
        contentText,
        r2Key,
        sizeBytes,
        sha256,
        changeNote: input.change_note ?? "",
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        sourceMachineId: hasSourcePath ? (input.source_machine_id ?? null) : null,
        sourceMachinePath: hasSourcePath ? (input.source_machine_path ?? null) : null,
      },
      now,
    );
  } catch (error) {
    // A failed commit acknowledgement may still leave a durable revision.
    if (r2Key) {
      try {
        if (!(await isArtifactObjectReferenced(db, r2Key))) await media.delete(r2Key);
      } catch {
        // If ownership cannot be verified or cleanup fails, preserve the original error.
      }
    }
    throw error;
  }

  try {
    await broadcast({ type: "artifact.published", artifact: published.artifact });
  } catch {
    // Broadcast failures must not roll back or retry a committed publication.
  }
  return published;
}
