import {
  MACHINE_MAX_ARTIFACT_BYTES,
  newId,
  type MachineReadArtifactBytesParams,
  type MachineReadArtifactBytesResult,
  type PublishArtifactInput,
  type WsFrame,
} from "@shiguang/shared";
import { sha256Hex } from "../lib/secrets";
import { isArtifactObjectReferenced, publishArtifactRecord } from "./repos/artifacts";
import type { SqliteDatabase } from "./sqlite";

interface PublicationContext {
  db: SqliteDatabase;
  media: Pick<R2Bucket, "put" | "delete">;
  now: number;
  readMachine: (params: MachineReadArtifactBytesParams) => Promise<MachineReadArtifactBytesResult>;
  broadcast: (frame: Extract<WsFrame, { type: "artifact.published" }>) => Promise<boolean>;
}

export async function publishArtifact(
  { db, media, now, readMachine, broadcast }: PublicationContext,
  input: PublishArtifactInput & { taskId?: string | null; runId?: string | null },
) {
  const artifactId = input.artifact_id ?? newId("art");
  let contentText = input.content_text ?? null;
  let mimeType = input.mime_type;
  let sizeBytes = 0;
  let sha256: string | null = null;
  let r2Key: string | null = null;

  if (input.source_machine_path && contentText === null) {
    const pulled = await readMachine({
      path: input.source_machine_path,
      maxBytes: MACHINE_MAX_ARTIFACT_BYTES,
    });
    mimeType ??= pulled.mimeType;
    const binary = atob(pulled.contentBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (input.type === "file") {
      // The upload owns a unique key before SQLite assigns a version at commit time.
      r2Key = `artifacts/${artifactId}/${newId("blob")}`;
      const uploaded = await media.put(r2Key, bytes, {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: mimeType },
      });
      if (!uploaded) throw new Error("产出物存储键已存在");
      sizeBytes = pulled.sizeBytes;
      sha256 = pulled.sha256;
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
  await broadcast({ type: "artifact.published", artifact: published.artifact });
  return published;
}
