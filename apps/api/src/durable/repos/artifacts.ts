import type {
  ArtifactCategory,
  ArtifactDetail,
  ArtifactRef,
  ArtifactRevision,
  ArtifactRevisionSummary,
  ArtifactShareState,
  ArtifactSummary,
  ArtifactType,
} from "@shiguang/shared";
import {
  dedupeArtifactRefs,
  newId,
  normalizeMime,
  SAFE_BITMAP_MIMES,
  toIso,
} from "@shiguang/shared";
import { ApiError, badRequest, notFound } from "../../lib/errors";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "../sqlite";

interface ArtifactRow {
  id: string;
  title: string;
  type: ArtifactType;
  mime_type: string;
  language: string | null;
  current_version: number;
  size_bytes: number;
  summary: string;
  task_id: string | null;
  run_id: string | null;
  source_machine_id: string | null;
  source_machine_path: string | null;
  share_epoch: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

interface ArtifactRevisionRow {
  id: string;
  artifact_id: string;
  version: number;
  title: string;
  type: ArtifactType;
  mime_type: string;
  language: string | null;
  summary: string;
  base_version: number | null;
  content_text: string | null;
  r2_key: string | null;
  size_bytes: number;
  sha256: string | null;
  change_note: string;
  task_id: string | null;
  run_id: string | null;
  source_machine_id: string | null;
  source_machine_path: string | null;
  created_at: number;
}

interface ArtifactShareRow {
  artifact_id: string;
  version: number;
  token_hash: string;
  binding_id: string;
  updated_at: number;
}

interface PublicArtifactShareRow {
  title: string;
  version: number;
  type: ArtifactType;
  mime_type: string;
  size_bytes: number;
  language: string | null;
  content_text: string | null;
  r2_key: string | null;
  binding_id: string;
}

/** Strict allowlist projection for anonymous public share resolution. */
export interface PublicArtifactShare {
  title: string;
  version: number;
  type: ArtifactType;
  mime_type: string;
  size_bytes: number;
  language: string | null;
  content_text: string | null;
  r2_key: string | null;
  binding_id: string;
  is_safe_image: boolean;
}

const SAFE_BITMAP_MIME_SQL = "('image/png','image/jpeg','image/webp','image/gif')";

const SAFE_STATIC_DOWNLOAD_MIMES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/yaml",
  "text/x-python",
  "text/x-go",
  "text/x-rust",
  "text/x-sql",
  "application/json",
  "application/pdf",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-tar",
  "application/yaml",
  "application/x-yaml",
  "application/sql",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/octet-stream",
]);

/** Force application/octet-stream for active or unvalidated content on downloads. */
export function safeDownloadMime(mimeType: string, isSafeImage: boolean): string {
  const base = normalizeMime(mimeType);
  if (isSafeImage && SAFE_BITMAP_MIMES.has(base)) return base;
  if (SAFE_STATIC_DOWNLOAD_MIMES.has(base)) return base;
  return "application/octet-stream";
}

export function isSafeBitmapArtifact(type: ArtifactType, mimeType: string): boolean {
  return type === "file" && SAFE_BITMAP_MIMES.has(normalizeMime(mimeType));
}

export const defaultMimeForType = (type: ArtifactType): string => {
  switch (type) {
    case "document":
      return "text/markdown";
    case "code":
      return "text/plain";
    case "data":
      return "application/json";
    case "file":
      return "application/octet-stream";
    case "web":
      return "text/html";
  }
};

const mapSummary = (row: ArtifactRow): ArtifactSummary => ({
  id: row.id,
  title: row.title,
  type: row.type,
  mime_type: row.mime_type,
  language: row.language,
  current_version: Number(row.current_version),
  size_bytes: Number(row.size_bytes),
  summary: row.summary,
  task_id: row.task_id,
  run_id: row.run_id,
  source_machine_id: row.source_machine_id,
  source_machine_path: row.source_machine_path,
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const downloadUrlFor = (artifactId: string, version: number): string =>
  `/api/artifacts/${artifactId}/versions/${version}/download`;

const mapRevision = (row: ArtifactRevisionRow): ArtifactRevision => ({
  id: row.id,
  artifact_id: row.artifact_id,
  version: Number(row.version),
  title: row.title,
  type: row.type,
  mime_type: row.mime_type,
  language: row.language,
  summary: row.summary,
  base_version:
    row.base_version === null || row.base_version === undefined ? null : Number(row.base_version),
  content_text: row.content_text,
  r2_key: row.r2_key,
  download_url: downloadUrlFor(row.artifact_id, Number(row.version)),
  size_bytes: Number(row.size_bytes),
  sha256: row.sha256,
  change_note: row.change_note,
  task_id: row.task_id,
  run_id: row.run_id,
  source_machine_id: row.source_machine_id,
  source_machine_path: row.source_machine_path,
  created_at: toIso(row.created_at)!,
});

const mapRevisionSummary = (row: ArtifactRevisionRow): ArtifactRevisionSummary => {
  const { content_text: _omitted, ...rest } = mapRevision(row);
  return rest;
};

const verifyExpectedSha256 = (
  actualSha256: string | null,
  expectedSha256?: string | null,
): void => {
  if (expectedSha256 === undefined || expectedSha256 === null) return;
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  if (!normalizedExpected) return;
  const normalizedActual = (actualSha256 ?? "").trim().toLowerCase();
  if (normalizedActual !== normalizedExpected) {
    throw new ApiError(409, "SHA256_MISMATCH", "产出物内容摘要与预期不一致");
  }
};

export interface PublishArtifactParams {
  /** Existing artifact ID when appending a revision. Omit when creating v1. */
  artifactId?: string;
  /** Pre-allocated ID used when creating v1 (e.g. to match an already-uploaded R2 key). */
  newArtifactId?: string;
  /** Creation baseline version (required when `artifactId` is provided, forbidden on v1). */
  baseVersion?: number | null;
  /** Head version observed before revising (required when `artifactId` is provided, forbidden on v1). */
  expectedCurrentVersion?: number | null;
  title: string;
  type: ArtifactType;
  mimeType?: string;
  language?: string | null;
  summary?: string;
  contentText?: string | null;
  r2Key?: string | null;
  sizeBytes: number;
  sha256?: string | null;
  changeNote?: string;
  taskId?: string | null;
  runId?: string | null;
  sourceMachineId?: string | null;
  sourceMachinePath?: string | null;
}

/** Atomically create a new Artifact (v1) or append an immutable revision (vN). */
export const publishArtifactRecord = (
  db: SqliteDatabase,
  input: PublishArtifactParams,
  now: number,
): Promise<{ artifact: ArtifactSummary; revision: ArtifactRevision; isNew: boolean }> =>
  db.transaction(async (tx) => {
    const isRevision = input.artifactId !== undefined;
    const mimeType = input.mimeType?.trim() || defaultMimeForType(input.type);
    const taskId = input.taskId ?? null;
    const runId = input.runId ?? null;
    const sourcePath = input.sourceMachinePath ?? null;
    const sourceId = sourcePath ? (input.sourceMachineId ?? null) : null;
    const language = input.language ?? null;
    const summary = input.summary ?? "";

    let id: string;
    let version: number;
    let baseVersion: number | null;

    if (input.artifactId !== undefined) {
      id = input.artifactId;
      if (
        input.baseVersion === undefined ||
        input.baseVersion === null ||
        !Number.isSafeInteger(input.baseVersion) ||
        input.baseVersion < 1 ||
        input.expectedCurrentVersion === undefined ||
        input.expectedCurrentVersion === null ||
        !Number.isSafeInteger(input.expectedCurrentVersion) ||
        input.expectedCurrentVersion < 1
      ) {
        throw badRequest("修订已有交付时必须提供有效的 base_version 与 expected_current_version");
      }

      const existing = await tx.get<ArtifactRow>(
        `SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
        id,
      );
      if (!existing) {
        throw notFound("产出物不存在");
      }

      const baseRow = await tx.get<{ id: string }>(
        `SELECT id FROM artifact_revisions WHERE artifact_id = ? AND version = ?`,
        id,
        input.baseVersion,
      );
      if (!baseRow) {
        throw new ApiError(404, "BASE_VERSION_NOT_FOUND", `基线版本 v${input.baseVersion} 不存在`);
      }

      const actualHead = Number(existing.current_version);
      if (actualHead !== input.expectedCurrentVersion) {
        throw new ApiError(
          409,
          "VERSION_CONFLICT",
          `当前版本已更新为 v${actualHead}（预期 v${input.expectedCurrentVersion}），请核对后再提交`,
        );
      }

      version = actualHead + 1;
      baseVersion = input.baseVersion;

      const updated = await tx.runCounted(
        `UPDATE artifacts
            SET title = ?, type = ?, mime_type = ?, language = ?, current_version = ?,
                size_bytes = ?, summary = ?, task_id = ?, run_id = ?, source_machine_id = ?, source_machine_path = ?,
                updated_at = ?
          WHERE id = ? AND current_version = ? AND deleted_at IS NULL`,
        input.title,
        input.type,
        mimeType,
        language,
        version,
        input.sizeBytes,
        summary,
        taskId,
        runId,
        sourceId,
        sourcePath,
        now,
        id,
        actualHead,
      );
      if (updated !== 1) {
        const latest = await tx.get<{ current_version: number }>(
          `SELECT current_version FROM artifacts WHERE id = ?`,
          id,
        );
        const latestVersion = latest ? Number(latest.current_version) : actualHead;
        throw new ApiError(
          409,
          "VERSION_CONFLICT",
          `当前版本已更新为 v${latestVersion}（预期 v${input.expectedCurrentVersion}），请核对后再提交`,
        );
      }
    } else {
      if (
        (input.baseVersion !== undefined && input.baseVersion !== null) ||
        (input.expectedCurrentVersion !== undefined && input.expectedCurrentVersion !== null)
      ) {
        throw badRequest("新建交付不得提供 base_version 或 expected_current_version");
      }
      id = input.newArtifactId ?? newId("art");
      version = 1;
      baseVersion = null;

      await tx.run(
        `INSERT INTO artifacts
          (id, title, type, mime_type, language, current_version, size_bytes, summary,
           task_id, run_id, source_machine_id, source_machine_path, share_epoch, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        id,
        input.title,
        input.type,
        mimeType,
        language,
        input.sizeBytes,
        summary,
        taskId,
        runId,
        sourceId,
        sourcePath,
        now,
        now,
      );
    }

    const revId = newId("arev");
    await tx.run(
      `INSERT INTO artifact_revisions
        (id, artifact_id, version, title, type, mime_type, language, summary, base_version,
         content_text, r2_key, size_bytes, sha256, change_note,
         task_id, run_id, source_machine_id, source_machine_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      id,
      version,
      input.title,
      input.type,
      mimeType,
      language,
      summary,
      baseVersion,
      input.contentText ?? null,
      input.r2Key ?? null,
      input.sizeBytes,
      input.sha256 ?? null,
      input.changeNote ?? (isRevision ? "" : "初始版本"),
      taskId,
      runId,
      sourceId,
      sourcePath,
      now,
    );

    const artifact = await tx.get<ArtifactRow>(`SELECT * FROM artifacts WHERE id = ?`, id);
    const revision = await tx.get<ArtifactRevisionRow>(
      `SELECT * FROM artifact_revisions WHERE id = ?`,
      revId,
    );
    if (!artifact || !revision) {
      throw new Error("Failed to reload published artifact revision");
    }
    return { artifact: mapSummary(artifact), revision: mapRevision(revision), isNew: !isRevision };
  });

export const isArtifactObjectReferenced = async (
  db: SqliteExecutor,
  key: string,
  excludeArtifactId?: string,
): Promise<boolean> => {
  if (excludeArtifactId) {
    return Boolean(
      await db.get(
        `SELECT 1 FROM artifact_revisions WHERE r2_key = ? AND artifact_id != ? LIMIT 1`,
        key,
        excludeArtifactId,
      ),
    );
  }
  return Boolean(await db.get(`SELECT 1 FROM artifact_revisions WHERE r2_key = ? LIMIT 1`, key));
};

export const listArtifacts = async (
  db: SqliteExecutor,
  filter: {
    type?: ArtifactType;
    category?: ArtifactCategory;
    taskId?: string;
    q?: string;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<{ items: ArtifactSummary[]; next_cursor: string | null }> => {
  if (filter.type !== undefined && filter.category !== undefined) {
    throw badRequest("type 与 category 不能同时指定");
  }
  const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
  const clauses: string[] = ["deleted_at IS NULL"];
  const params: SqliteValue[] = [];
  if (filter.type) {
    clauses.push("type = ?");
    params.push(filter.type);
  } else if (filter.category) {
    switch (filter.category) {
      case "web":
        clauses.push("type = 'web'");
        break;
      case "document":
        clauses.push("type = 'document'");
        break;
      case "data":
        clauses.push("type = 'data'");
        break;
      case "image":
        clauses.push(`(type = 'file' AND lower(trim(mime_type)) IN ${SAFE_BITMAP_MIME_SQL})`);
        break;
      case "file":
        clauses.push(
          `(type = 'code' OR (type = 'file' AND lower(trim(mime_type)) NOT IN ${SAFE_BITMAP_MIME_SQL}))`,
        );
        break;
    }
  }
  if (filter.taskId) {
    clauses.push(
      "EXISTS (SELECT 1 FROM artifact_revisions r WHERE r.artifact_id = artifacts.id AND r.task_id = ?)",
    );
    params.push(filter.taskId);
  }
  if (filter.q?.trim()) {
    const like = `%${filter.q.trim().replaceAll(/[%_\\]/g, "\\$&")}%`;
    clauses.push("(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')");
    params.push(like, like);
  }
  if (filter.cursor) {
    const sep = filter.cursor.indexOf("|");
    if (sep !== -1) {
      const cursorMs = Date.parse(filter.cursor.slice(0, sep));
      const cursorId = filter.cursor.slice(sep + 1);
      if (!Number.isNaN(cursorMs) && cursorId.length > 0) {
        clauses.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
        params.push(cursorMs, cursorMs, cursorId);
      }
    } else {
      const cursorMs = Date.parse(filter.cursor);
      if (!Number.isNaN(cursorMs)) {
        clauses.push("updated_at < ?");
        params.push(cursorMs);
      }
    }
  }
  params.push(limit + 1);
  const rows = await db.all<ArtifactRow>(
    `SELECT * FROM artifacts WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ...params,
  );
  const page = rows.slice(0, limit);
  const lastItem = rows.length > limit ? page[page.length - 1] : undefined;
  const nextCursor = lastItem
    ? `${new Date(lastItem.updated_at).toISOString()}|${lastItem.id}`
    : null;
  return { items: page.map(mapSummary), next_cursor: nextCursor };
};

export const getArtifactSummary = async (
  db: SqliteExecutor,
  id: string,
): Promise<ArtifactSummary | null> => {
  const row = await db.get<ArtifactRow>(
    `SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
    id,
  );
  return row ? mapSummary(row) : null;
};

export const getArtifactDetail = async (
  db: SqliteExecutor,
  id: string,
): Promise<ArtifactDetail | null> => {
  const row = await db.get<ArtifactRow>(
    `SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
    id,
  );
  if (!row) return null;
  const revRows = await db.all<ArtifactRevisionRow>(
    `SELECT * FROM artifact_revisions WHERE artifact_id = ? ORDER BY version DESC`,
    id,
  );
  const current =
    revRows.find((r) => Number(r.version) === Number(row.current_version)) ?? revRows[0];
  if (!current) return null;
  return {
    artifact: mapSummary(row),
    current_revision: mapRevision(current),
    revisions: revRows.map(mapRevisionSummary),
  };
};

export const getArtifactRevision = async (
  db: SqliteExecutor,
  id: string,
  version: number,
  expectedSha256?: string | null,
): Promise<{ artifact: ArtifactSummary; revision: ArtifactRevision } | null> => {
  const row = await db.get<ArtifactRow>(
    `SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
    id,
  );
  if (!row) return null;
  const rev = await db.get<ArtifactRevisionRow>(
    `SELECT * FROM artifact_revisions WHERE artifact_id = ? AND version = ?`,
    id,
    version,
  );
  if (!rev) return null;
  verifyExpectedSha256(rev.sha256, expectedSha256);
  return { artifact: mapSummary(row), revision: mapRevision(rev) };
};

/** Read latest or exact version of an artifact, optionally checking expected SHA-256. */
export const readArtifact = async (
  db: SqliteExecutor,
  id: string,
  version?: number,
  expectedSha256?: string | null,
): Promise<ArtifactDetail | null> => {
  if (version !== undefined) {
    const found = await getArtifactRevision(db, id, version, expectedSha256);
    if (!found) return null;
    return {
      artifact: found.artifact,
      current_revision: found.revision,
      revisions: [],
    };
  }
  const detail = await getArtifactDetail(db, id);
  if (!detail) return null;
  verifyExpectedSha256(detail.current_revision.sha256, expectedSha256);
  return detail;
};

/** Soft-delete artifact and atomically revoke any active public share binding. */
export const deleteArtifact = (db: SqliteDatabase, id: string, now: number): Promise<boolean> =>
  db.transaction(async (tx) => {
    const existing = await tx.get<{ id: string }>(
      `SELECT id FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
      id,
    );
    if (!existing) return false;
    await tx.run(`DELETE FROM artifact_shares WHERE artifact_id = ?`, id);
    const changed = await tx.runCounted(
      `UPDATE artifacts
          SET share_epoch = share_epoch + 1, deleted_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
      now,
      now,
      id,
    );
    return changed > 0;
  });

const DELETED_ARTIFACT_GC_GRACE_MS = 10 * 60_000;
const DELETED_ARTIFACT_GC_RETRY_MS = 60_000;

/** Earliest time the alarm should wake to reclaim soft-deleted artifacts, if any are pending. */
export const nextDeletedArtifactGcAt = async (
  db: SqliteExecutor,
  now: number,
): Promise<number | undefined> => {
  const row = await db.get<{ at: number | null }>(
    `SELECT MIN(a.deleted_at) AS at
       FROM artifacts a
      WHERE a.deleted_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM artifact_revisions ar WHERE ar.artifact_id = a.id)`,
  );
  if (row?.at === null || row?.at === undefined) return undefined;
  return Math.max(
    Number(row.at) + DELETED_ARTIFACT_GC_GRACE_MS,
    now + DELETED_ARTIFACT_GC_RETRY_MS,
  );
};

export interface ArtifactGcResult {
  deletedArtifacts: number;
  deletedObjects: number;
  deletedRevisions: number;
  failedArtifacts: number;
}

/**
 * Reclaim R2 blobs and revision rows for soft-deleted artifacts older than 10 minutes.
 * Re-checks object reference counts before deletion and retains revision rows on R2 failure so
 * subsequent alarm runs retry safely.
 */
export const gcDeletedArtifacts = async (
  db: SqliteDatabase,
  media: Pick<R2Bucket, "delete">,
  now: number,
  batchSize = 20,
): Promise<ArtifactGcResult> => {
  const limit = Math.min(Math.max(Math.trunc(batchSize), 1), 100);
  const cutoff = now - DELETED_ARTIFACT_GC_GRACE_MS;
  const rows = await db.all<{ id: string }>(
    `SELECT a.id
       FROM artifacts a
      WHERE a.deleted_at IS NOT NULL
        AND a.deleted_at <= ?
        AND EXISTS (SELECT 1 FROM artifact_revisions ar WHERE ar.artifact_id = a.id)
      ORDER BY a.deleted_at ASC
      LIMIT ?`,
    cutoff,
    limit,
  );

  let deletedArtifacts = 0;
  let deletedObjects = 0;
  let deletedRevisions = 0;
  let failedArtifacts = 0;

  for (const row of rows) {
    const revRows = await db.all<{ id: string; r2_key: string | null }>(
      `SELECT id, r2_key FROM artifact_revisions WHERE artifact_id = ?`,
      row.id,
    );
    const uniqueKeys = [...new Set(revRows.map((r) => r.r2_key).filter((k): k is string => !!k))];

    let failed = false;
    for (const key of uniqueKeys) {
      try {
        if (await isArtifactObjectReferenced(db, key, row.id)) continue;
        await media.delete(key);
        deletedObjects += 1;
      } catch {
        failed = true;
        break;
      }
    }

    if (failed) {
      failedArtifacts += 1;
      continue;
    }

    const removed = await db.transaction(async (tx) => {
      const stillDeleted = await tx.get<{ id: string }>(
        `SELECT id FROM artifacts WHERE id = ? AND deleted_at IS NOT NULL`,
        row.id,
      );
      if (!stillDeleted) return 0;
      await tx.run(`DELETE FROM artifact_shares WHERE artifact_id = ?`, row.id);
      return tx.runCounted(`DELETE FROM artifact_revisions WHERE artifact_id = ?`, row.id);
    });
    deletedArtifacts += 1;
    deletedRevisions += removed;
  }

  return { deletedArtifacts, deletedObjects, deletedRevisions, failedArtifacts };
};

export interface OrphanArtifactScanResult {
  scanned: number;
  deleted: number;
  skippedRecent: number;
}

/**
 * Scan R2 keys under `artifacts/` for unreferenced orphans older than `graceMs`.
 * Protects in-flight or recent uploads by skipping objects uploaded after `now - graceMs`,
 * and re-checks SQLite references immediately before deletion.
 */
export const scanOrphanArtifactObjects = async (
  db: SqliteExecutor,
  media: Pick<R2Bucket, "list" | "delete">,
  now: number,
  options: { graceMs?: number; limit?: number } = {},
): Promise<OrphanArtifactScanResult> => {
  const graceMs = options.graceMs ?? DELETED_ARTIFACT_GC_GRACE_MS;
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 1000);
  const cutoff = now - graceMs;
  const listed = await media.list({ prefix: "artifacts/", limit });

  let scanned = 0;
  let deleted = 0;
  let skippedRecent = 0;

  for (const obj of listed.objects) {
    scanned += 1;
    if (obj.uploaded.getTime() > cutoff) {
      skippedRecent += 1;
      continue;
    }
    if (await isArtifactObjectReferenced(db, obj.key)) {
      continue;
    }
    await media.delete(obj.key);
    deleted += 1;
  }

  return { scanned, deleted, skippedRecent };
};

export const listArtifactRevisionsForTask = async (
  db: SqliteExecutor,
  taskId: string,
): Promise<ArtifactRevisionSummary[]> => {
  const rows = await db.all<ArtifactRevisionRow>(
    `SELECT ar.*
       FROM artifact_revisions ar
       JOIN artifacts a ON a.id = ar.artifact_id
      WHERE ar.task_id = ? AND a.deleted_at IS NULL
      ORDER BY ar.created_at DESC, ar.version DESC`,
    taskId,
  );
  return rows.map(mapRevisionSummary);
};

export const listArtifactRefsForRun = async (
  db: SqliteExecutor,
  runId: string,
): Promise<ArtifactRef[]> => {
  const rows = await db.all<{ artifact_id: string; version: number }>(
    `SELECT ar.artifact_id, ar.version
       FROM artifact_revisions ar
       JOIN artifacts a ON a.id = ar.artifact_id
      WHERE ar.run_id = ? AND a.deleted_at IS NULL
      ORDER BY ar.created_at ASC, ar.version ASC`,
    runId,
  );
  return dedupeArtifactRefs(
    rows.map((r) => ({ artifact_id: r.artifact_id, version: Number(r.version) })),
  );
};

export const countArtifacts = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM artifacts WHERE deleted_at IS NULL`,
  );
  return Number(row?.count ?? 0);
};

/* ------------------------------------------------------------------ */
/* Public share management (RFC-0008 §5)                               */
/* ------------------------------------------------------------------ */

export const getArtifactShareState = async (
  db: SqliteExecutor,
  artifactId: string,
): Promise<ArtifactShareState | null> => {
  const art = await db.get<{ share_epoch: number }>(
    `SELECT share_epoch FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
    artifactId,
  );
  if (!art) return null;
  const share = await db.get<ArtifactShareRow>(
    `SELECT artifact_id, version, token_hash, binding_id, updated_at
       FROM artifact_shares
      WHERE artifact_id = ?`,
    artifactId,
  );
  return {
    share_epoch: Number(art.share_epoch),
    share: share
      ? {
          version: Number(share.version),
          binding_id: share.binding_id,
          updated_at: toIso(share.updated_at)!,
        }
      : null,
  };
};

export const createArtifactShare = (
  db: SqliteDatabase,
  input: {
    artifactId: string;
    version: number;
    expectedShareEpoch: number;
    tokenHash: string;
  },
  now: number,
): Promise<ArtifactShareState> =>
  db.transaction(async (tx) => {
    const art = await tx.get<{ id: string; share_epoch: number }>(
      `SELECT id, share_epoch FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
      input.artifactId,
    );
    if (!art) throw notFound("产出物不存在");

    const currentEpoch = Number(art.share_epoch);
    if (currentEpoch !== input.expectedShareEpoch) {
      throw new ApiError(409, "SHARE_CONFLICT", "分享授权状态已变化，请刷新后再试");
    }

    const existing = await tx.get<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_shares WHERE artifact_id = ?`,
      input.artifactId,
    );
    if (existing) {
      throw new ApiError(409, "SHARE_CONFLICT", "该交付已存在有效分享链接，请先撤销或直接更新版本");
    }

    const rev = await tx.get<{ id: string }>(
      `SELECT id FROM artifact_revisions WHERE artifact_id = ? AND version = ?`,
      input.artifactId,
      input.version,
    );
    if (!rev) throw notFound("产出物版本不存在");

    const bindingId = newId("sbind");
    await tx.run(
      `INSERT INTO artifact_shares (artifact_id, version, token_hash, binding_id, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      input.artifactId,
      input.version,
      input.tokenHash,
      bindingId,
      now,
    );

    const updated = await tx.runCounted(
      `UPDATE artifacts
          SET share_epoch = share_epoch + 1
        WHERE id = ? AND share_epoch = ? AND deleted_at IS NULL`,
      input.artifactId,
      input.expectedShareEpoch,
    );
    if (updated !== 1) {
      throw new ApiError(409, "SHARE_CONFLICT", "分享授权状态已变化，请刷新后再试");
    }

    return {
      share_epoch: currentEpoch + 1,
      share: {
        version: input.version,
        binding_id: bindingId,
        updated_at: toIso(now)!,
      },
    };
  });

export const updateArtifactShare = (
  db: SqliteDatabase,
  input: {
    artifactId: string;
    version: number;
    bindingId: string;
  },
  now: number,
): Promise<ArtifactShareState> =>
  db.transaction(async (tx) => {
    const art = await tx.get<{ id: string; share_epoch: number }>(
      `SELECT id, share_epoch FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
      input.artifactId,
    );
    if (!art) throw notFound("产出物不存在");

    const existing = await tx.get<{ binding_id: string }>(
      `SELECT binding_id FROM artifact_shares WHERE artifact_id = ?`,
      input.artifactId,
    );
    if (!existing || existing.binding_id !== input.bindingId) {
      throw new ApiError(409, "SHARE_CONFLICT", "分享绑定已变更或已撤销，请刷新后再试");
    }

    const rev = await tx.get<{ id: string }>(
      `SELECT id FROM artifact_revisions WHERE artifact_id = ? AND version = ?`,
      input.artifactId,
      input.version,
    );
    if (!rev) throw notFound("产出物版本不存在");

    const nextBindingId = newId("sbind");
    const changed = await tx.runCounted(
      `UPDATE artifact_shares
          SET version = ?, binding_id = ?, updated_at = ?
        WHERE artifact_id = ? AND binding_id = ?`,
      input.version,
      nextBindingId,
      now,
      input.artifactId,
      input.bindingId,
    );
    if (changed !== 1) {
      throw new ApiError(409, "SHARE_CONFLICT", "分享绑定已变更或已撤销，请刷新后再试");
    }

    await tx.run(
      `UPDATE artifacts SET share_epoch = share_epoch + 1 WHERE id = ? AND deleted_at IS NULL`,
      input.artifactId,
    );

    return {
      share_epoch: Number(art.share_epoch) + 1,
      share: {
        version: input.version,
        binding_id: nextBindingId,
        updated_at: toIso(now)!,
      },
    };
  });

export const deleteArtifactShare = (
  db: SqliteDatabase,
  input: {
    artifactId: string;
    bindingId: string;
  },
  _now: number,
): Promise<ArtifactShareState> =>
  db.transaction(async (tx) => {
    const art = await tx.get<{ id: string; share_epoch: number }>(
      `SELECT id, share_epoch FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
      input.artifactId,
    );
    if (!art) throw notFound("产出物不存在");

    const changed = await tx.runCounted(
      `DELETE FROM artifact_shares WHERE artifact_id = ? AND binding_id = ?`,
      input.artifactId,
      input.bindingId,
    );
    if (changed !== 1) {
      throw new ApiError(409, "SHARE_CONFLICT", "分享绑定已变更或已撤销，请刷新后再试");
    }

    await tx.run(
      `UPDATE artifacts SET share_epoch = share_epoch + 1 WHERE id = ? AND deleted_at IS NULL`,
      input.artifactId,
    );

    return {
      share_epoch: Number(art.share_epoch) + 1,
      share: null,
    };
  });

/** Resolve an active public share strictly by allowlisted fields (no internal IDs or history). */
export const resolvePublicArtifactShare = async (
  db: SqliteExecutor,
  tokenHash: string,
): Promise<PublicArtifactShare | null> => {
  const row = await db.get<PublicArtifactShareRow>(
    `SELECT
       r.title AS title,
       r.version AS version,
       r.type AS type,
       r.mime_type AS mime_type,
       r.size_bytes AS size_bytes,
       r.language AS language,
       r.content_text AS content_text,
       r.r2_key AS r2_key,
       s.binding_id AS binding_id
     FROM artifact_shares s
     JOIN artifacts a ON a.id = s.artifact_id AND a.deleted_at IS NULL
     JOIN artifact_revisions r ON r.artifact_id = s.artifact_id AND r.version = s.version
     WHERE s.token_hash = ?
     LIMIT 1`,
    tokenHash,
  );
  if (!row) return null;
  const mime = normalizeMime(row.mime_type);
  return {
    title: row.title,
    version: Number(row.version),
    type: row.type,
    mime_type: mime,
    size_bytes: Number(row.size_bytes),
    language: row.language,
    content_text: row.content_text,
    r2_key: row.r2_key,
    binding_id: row.binding_id,
    is_safe_image: isSafeBitmapArtifact(row.type, mime),
  };
};
