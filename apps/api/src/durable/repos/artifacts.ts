import type {
  ArtifactCategory,
  ArtifactDetail,
  ArtifactRef,
  ArtifactRevision,
  ArtifactRevisionSummary,
  ArtifactSummary,
  ArtifactType,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { badRequest, conflict, notFound } from "../../lib/errors";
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
  language: string | null;
  summary: string;
  base_version: number | null;
  mime_type: string;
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
  language: row.language,
  summary: row.summary,
  base_version: row.base_version,
  mime_type: row.mime_type,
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

const defaultMimeForType = (type: ArtifactType): string => {
  switch (type) {
    case "web":
      return "text/html";
    case "document":
      return "text/markdown";
    case "code":
      return "text/plain";
    case "data":
      return "application/json";
    case "file":
      return "application/octet-stream";
  }
};

export interface PublishArtifactParams {
  /** New uploads may already have a server-allocated ID for their R2 key. */
  artifactId?: string;
  baseVersion?: number;
  expectedCurrentVersion?: number;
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
    const id = input.artifactId ?? newId("art");
    const mimeType = input.mimeType?.trim() || defaultMimeForType(input.type);
    const { baseVersion, expectedCurrentVersion } = input;
    const revising = baseVersion !== undefined || expectedCurrentVersion !== undefined;
    if (
      revising &&
      (!input.artifactId ||
        baseVersion === undefined ||
        expectedCurrentVersion === undefined ||
        !Number.isSafeInteger(baseVersion) ||
        !Number.isSafeInteger(expectedCurrentVersion) ||
        baseVersion < 1 ||
        baseVersion > expectedCurrentVersion)
    ) {
      throw badRequest("修订需要有效的交付 ID、基线版本和预期当前版本");
    }
    const existing = await tx.get<ArtifactRow>("SELECT * FROM artifacts WHERE id = ?", id);
    if (existing?.deleted_at != null || (revising && !existing)) throw notFound("交付不存在");
    if (existing) {
      if (baseVersion === undefined || expectedCurrentVersion === undefined) {
        throw badRequest("修订必须指定基线版本和预期当前版本");
      }
      const base = await tx.get(
        "SELECT 1 FROM artifact_revisions WHERE artifact_id = ? AND version = ?",
        id,
        baseVersion,
      );
      if (!base) throw notFound("交付基线不存在");
      if (existing.current_version !== expectedCurrentVersion) {
        throw conflict(
          `交付已更新，当前版本为 v${existing.current_version}`,
          existing.current_version,
        );
      }
    }
    const version = existing ? existing.current_version + 1 : 1;
    const taskId = input.taskId ?? null;
    const runId = input.runId ?? null;
    const sourcePath = input.sourceMachinePath ?? null;
    const sourceId = sourcePath ? (input.sourceMachineId ?? null) : null;

    if (existing) {
      await tx.run(
        `UPDATE artifacts
            SET title = ?, type = ?, mime_type = ?, language = ?, current_version = ?,
                size_bytes = ?, summary = ?, task_id = ?, run_id = ?, source_machine_id = ?, source_machine_path = ?,
                updated_at = ?
          WHERE id = ?`,
        input.title,
        input.type,
        mimeType,
        input.language ?? null,
        version,
        input.sizeBytes,
        input.summary ?? "",
        taskId,
        runId,
        sourceId,
        sourcePath,
        now,
        id,
      );
    } else {
      await tx.run(
        `INSERT INTO artifacts
          (id, title, type, mime_type, language, current_version, size_bytes, summary,
           task_id, run_id, source_machine_id, source_machine_path, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        input.title,
        input.type,
        mimeType,
        input.language ?? null,
        input.sizeBytes,
        input.summary ?? "",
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
        (id, artifact_id, version, title, type, language, summary, base_version,
         mime_type, content_text, r2_key, size_bytes, sha256, change_note, task_id, run_id,
         source_machine_id, source_machine_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      id,
      version,
      input.title,
      input.type,
      input.language ?? null,
      input.summary ?? "",
      baseVersion ?? null,
      mimeType,
      input.contentText ?? null,
      input.r2Key ?? null,
      input.sizeBytes,
      input.sha256 ?? null,
      input.changeNote ?? (existing ? "" : "初始版本"),
      taskId,
      runId,
      sourceId,
      sourcePath,
      now,
    );
    if (runId) {
      // Only committed outputs enter the run and its callback, never the input references.
      await tx.run(
        `UPDATE task_runs SET
          artifact_refs_json = json_insert(artifact_refs_json, '$[#]', json_object('artifact_id', ?, 'version', ?)),
          published_artifact_refs_json = json_insert(published_artifact_refs_json, '$[#]', json_object('artifact_id', ?, 'version', ?))
         WHERE id = ?`,
        id,
        version,
        id,
        version,
        runId,
      );
    }
    const artifact = (await tx.get<ArtifactRow>(`SELECT * FROM artifacts WHERE id = ?`, id))!;
    const revision = (await tx.get<ArtifactRevisionRow>(
      `SELECT * FROM artifact_revisions WHERE id = ?`,
      revId,
    ))!;
    return { artifact: mapSummary(artifact), revision: mapRevision(revision), isNew: !existing };
  });

export const isArtifactObjectReferenced = async (
  db: SqliteExecutor,
  key: string,
): Promise<boolean> =>
  Boolean(await db.get(`SELECT 1 FROM artifact_revisions WHERE r2_key = ? LIMIT 1`, key));

export interface ArtifactListFilter {
  type?: ArtifactType;
  category?: ArtifactCategory;
  taskId?: string;
  q?: string;
  cursor?: string;
  limit?: number;
}

export const listArtifacts = async (
  db: SqliteExecutor,
  filter: ArtifactListFilter = {},
): Promise<{ items: ArtifactSummary[]; next_cursor: string | null }> => {
  const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
  const clauses: string[] = ["deleted_at IS NULL"];
  const params: SqliteValue[] = [];
  if (filter.type) {
    clauses.push("type = ?");
    params.push(filter.type);
  }
  if (filter.category) {
    const image = "lower(mime_type) IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')";
    if (filter.category === "image") clauses.push(`(type = 'file' AND ${image})`);
    else if (filter.category === "file") {
      clauses.push(`(type = 'code' OR (type = 'file' AND NOT ${image}))`);
    } else {
      clauses.push("type = ?");
      params.push(filter.category);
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
  const cursorMs = filter.cursor ? Date.parse(filter.cursor) : NaN;
  if (!Number.isNaN(cursorMs)) {
    clauses.push("updated_at < ?");
    params.push(cursorMs);
  }
  params.push(limit + 1);
  const rows = await db.all<ArtifactRow>(
    `SELECT * FROM artifacts WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
    ...params,
  );
  const page = rows.slice(0, limit);
  const nextCursor =
    rows.length > limit && page.length > 0 ? toIso(page[page.length - 1]!.updated_at) : null;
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
    `SELECT id, artifact_id, version, title, type, language, summary, base_version, mime_type,
            CASE WHEN version = ? THEN content_text END AS content_text,
            r2_key, size_bytes, sha256, change_note, task_id, run_id, source_machine_id,
            source_machine_path, created_at
       FROM artifact_revisions WHERE artifact_id = ? ORDER BY version DESC`,
    row.current_version,
    id,
  );
  const current = revRows.find((revision) => revision.version === row.current_version);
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
  return { artifact: mapSummary(row), revision: mapRevision(rev) };
};

export interface SoftDeleteArtifactResult {
  shareEpoch: number;
}

/** 仅在当前事务内执行软删除并写入保留期；公开分享撤销、GC 入队与生命周期审计由上层 ArtifactService 协调。 */
export const softDeleteArtifactRecord = async (
  db: SqliteExecutor,
  id: string,
  now: number,
  purgeAfter: number,
): Promise<SoftDeleteArtifactResult | null> => {
  const row = await db.get<{ share_epoch: number }>(
    `SELECT share_epoch FROM artifacts WHERE id = ? AND deleted_at IS NULL`,
    id,
  );
  if (!row) return null;
  const changed = await db.runCounted(
    `UPDATE artifacts SET deleted_at = ?, purge_after = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL`,
    now,
    purgeAfter,
    now,
    id,
  );
  if (changed === 0) return null;
  return { shareEpoch: row.share_epoch };
};

export const listArtifactsForTask = async (
  db: SqliteExecutor,
  taskId: string,
): Promise<ArtifactRevisionSummary[]> => {
  const rows = await db.all<ArtifactRevisionRow>(
    `SELECT r.id, r.artifact_id, r.version, r.title, r.type, r.language, r.summary,
            r.base_version, r.mime_type, NULL AS content_text, r.r2_key, r.size_bytes,
            r.sha256, r.change_note, r.task_id, r.run_id, r.source_machine_id,
            r.source_machine_path, r.created_at
       FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id
     WHERE r.task_id = ? AND a.deleted_at IS NULL ORDER BY r.created_at DESC, r.rowid DESC`,
    taskId,
  );
  return rows.map(mapRevisionSummary);
};

export const listArtifactRefsForRun = async (
  db: SqliteExecutor,
  runId: string,
): Promise<ArtifactRef[]> =>
  db.all<ArtifactRef>(
    `SELECT r.artifact_id, r.version FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.run_id = ? AND a.deleted_at IS NULL ORDER BY r.created_at, r.rowid`,
    runId,
  );

// The existing UserHub import also receives exact revision references.
export { listArtifactRefsForRun as listArtifactIdsForRun };

export const countArtifacts = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM artifacts WHERE deleted_at IS NULL`,
  );
  return Number(row?.count ?? 0);
};
