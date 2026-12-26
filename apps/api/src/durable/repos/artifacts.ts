import type {
  ArtifactDetail,
  ArtifactRevision,
  ArtifactRevisionSummary,
  ArtifactSummary,
  ArtifactType,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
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
  artifactId?: string;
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
    const existing = input.artifactId
      ? await tx.get<ArtifactRow>(`SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL`, id)
      : undefined;
    const version = existing ? Number(existing.current_version) + 1 : 1;
    const taskId = input.taskId ?? existing?.task_id ?? null;
    const runId = input.runId ?? existing?.run_id ?? null;
    const sourcePath = input.sourceMachinePath ?? null;
    const sourceId = sourcePath ? (input.sourceMachineId ?? null) : null;

    if (existing) {
      await tx.run(
        `UPDATE artifacts
            SET title = ?, type = ?, mime_type = ?, language = ?, current_version = ?,
                size_bytes = ?, summary = ?, task_id = ?, run_id = ?, source_machine_id = ?, source_machine_path = ?,
                updated_at = ?
          WHERE id = ?`,
        input.title || existing.title,
        input.type || existing.type,
        mimeType,
        input.language !== undefined ? input.language : existing.language,
        version,
        input.sizeBytes,
        input.summary ?? existing.summary,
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
        (id, artifact_id, version, mime_type, content_text, r2_key, size_bytes, sha256,
         change_note, task_id, run_id, source_machine_id, source_machine_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      id,
      version,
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

export const listArtifacts = async (
  db: SqliteExecutor,
  filter: {
    type?: ArtifactType;
    taskId?: string;
    q?: string;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<{ items: ArtifactSummary[]; next_cursor: string | null }> => {
  const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
  const clauses: string[] = ["deleted_at IS NULL"];
  const params: SqliteValue[] = [];
  if (filter.type) {
    clauses.push("type = ?");
    params.push(filter.type);
  }
  if (filter.taskId) {
    clauses.push("task_id = ?");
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
    `SELECT * FROM artifact_revisions WHERE artifact_id = ? ORDER BY version DESC`,
    id,
  );
  const current = revRows[0];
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

export const deleteArtifact = async (
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<boolean> => {
  const changed = await db.runCounted(
    `UPDATE artifacts SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    now,
    now,
    id,
  );
  return changed > 0;
};

export const listArtifactsForTask = async (
  db: SqliteExecutor,
  taskId: string,
): Promise<ArtifactSummary[]> => {
  const rows = await db.all<ArtifactRow>(
    `SELECT * FROM artifacts WHERE task_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC`,
    taskId,
  );
  return rows.map(mapSummary);
};

export const listArtifactIdsForRun = async (
  db: SqliteExecutor,
  runId: string,
): Promise<string[]> => {
  const rows = await db.all<{ artifact_id: string }>(
    `SELECT DISTINCT artifact_id FROM artifact_revisions WHERE run_id = ? ORDER BY created_at ASC`,
    runId,
  );
  return rows.map((r) => r.artifact_id);
};

export const countArtifacts = async (db: SqliteExecutor): Promise<number> => {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM artifacts WHERE deleted_at IS NULL`,
  );
  return Number(row?.count ?? 0);
};
