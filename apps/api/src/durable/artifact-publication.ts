import {
  MACHINE_MAX_ARTIFACT_BYTES,
  newId,
  type ArtifactRevision,
  type ArtifactSummary,
  type MachineReadArtifactBytesParams,
  type MachineReadArtifactBytesResult,
  type PublishArtifactInput,
  type MachineRole,
  type WsFrame,
} from "@shiguang/shared";
import { ApiError, badRequest, forbidden } from "../lib/errors";
import { sha256Hex } from "../lib/secrets";
import { isArtifactObjectReferenced, publishArtifactRecord } from "./repos/artifacts";
import type { SqliteDatabase } from "./sqlite";

export type PublishArtifactResult =
  | { ok: true; artifact: ArtifactSummary; revision: ArtifactRevision; isNew: boolean }
  | {
      ok: false;
      error: "not_found" | "version_conflict" | "forbidden" | "bad_request";
      message: string;
      current_version?: number;
    };

export const toPublishArtifactFailure = (error: unknown): PublishArtifactResult | null => {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 404) return { ok: false, error: "not_found", message: error.message };
  if (error.status === 409) {
    return {
      ok: false,
      error: "version_conflict",
      message: error.message,
      ...(error.currentVersion !== undefined ? { current_version: error.currentVersion } : {}),
    };
  }
  if (error.status === 403) return { ok: false, error: "forbidden", message: error.message };
  if (error.status === 400) return { ok: false, error: "bad_request", message: error.message };
  return null;
};

interface PublicationContext {
  db: SqliteDatabase;
  media: Pick<R2Bucket, "put" | "delete">;
  now: number;
  authorizedMachineId?: string | null;
  authorizedMachineRole?: MachineRole | null;
  readMachine: (params: MachineReadArtifactBytesParams) => Promise<MachineReadArtifactBytesResult>;
  broadcast: (frame: Extract<WsFrame, { type: "artifact.published" }>) => Promise<boolean>;
}

export async function publishArtifact(
  {
    db,
    media,
    now,
    authorizedMachineId,
    authorizedMachineRole,
    readMachine,
    broadcast,
  }: PublicationContext,
  input: PublishArtifactInput & { taskId?: string | null; runId?: string | null },
) {
  const artifactId = input.artifact_id ?? newId("art");
  let contentText = input.content_text ?? null;
  let mimeType = input.mime_type;
  let sizeBytes = 0;
  let sha256: string | null = null;
  let r2Key: string | null = null;

  if (
    input.source_machine_path &&
    contentText === null &&
    authorizedMachineId !== undefined &&
    (!authorizedMachineId ||
      !["primary", "server"].includes(authorizedMachineRole ?? "") ||
      input.source_machine_id !== authorizedMachineId)
  ) {
    throw forbidden("交付来源未获任务设备授权");
  }

  if (input.source_machine_path && contentText === null) {
    const pulled = await readMachine({
      path: input.source_machine_path,
      maxBytes: MACHINE_MAX_ARTIFACT_BYTES,
    });
    mimeType ??= pulled.mimeType;
    const binary = atob(pulled.contentBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (bytes.byteLength !== pulled.sizeBytes || bytes.byteLength > MACHINE_MAX_ARTIFACT_BYTES) {
      throw badRequest("交付内容大小与校验信息不符");
    }
    const actualSha256 = await sha256Hex(bytes);
    if (!pulled.sha256 || actualSha256 !== pulled.sha256.trim().toLowerCase()) {
      throw badRequest("交付内容 SHA-256 校验失败");
    }
    if (input.type === "file") {
      // The upload owns a unique key before SQLite assigns a version at commit time.
      r2Key = `artifacts/${artifactId}/${newId("blob")}`;
      const uploaded = await media.put(r2Key, bytes, {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: mimeType },
      });
      if (!uploaded) throw new ApiError(409, "STORAGE_CONFLICT", "交付存储键已存在");
      sizeBytes = bytes.byteLength;
      sha256 = actualSha256;
    } else {
      contentText = new TextDecoder().decode(bytes);
    }
  }

  if (contentText !== null) {
    const encoded = new TextEncoder().encode(contentText);
    sizeBytes = encoded.byteLength;
    sha256 = await sha256Hex(encoded);
  }

  let published;
  try {
    published = await publishArtifactRecord(
      db,
      {
        artifactId,
        ...(input.artifact_id != null
          ? {
              baseVersion: input.base_version,
              expectedCurrentVersion: input.expected_current_version,
            }
          : {}),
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
        taskId: input.taskId,
        runId: input.runId,
        sourceMachineId: input.content_text === undefined ? input.source_machine_id : null,
        sourceMachinePath: input.content_text === undefined ? input.source_machine_path : null,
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
    /* Reconnect reloads the committed snapshot. */
  }
  return published;
}
