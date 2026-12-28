import type {
  MemoryFile,
  MemoryFileSummary,
  MemoryReference,
  MemoryRevision,
  MemorySearchHit,
  MemorySource,
  MemoryTree,
  MemoryWriteOutcome,
} from "@shiguang/shared";
import { ftsPhrase, isFtsQueryUsable, newId, toIso } from "@shiguang/shared";
import { badRequest, notFound } from "../../lib/errors";
import { markdownTitle, truncate } from "../../lib/text";
import {
  appendCoreEntry,
  type CoreAppend,
  DEFAULT_PROFILE_MD,
  DEFAULT_SOUL_MD,
  formatProfileContext,
  limitContext,
  readProfile,
  removedCoreEntry,
  validateCoreMarkdown,
} from "../../services/profile";
import type { SqliteExecutor, SqliteValue } from "../sqlite";

export interface MemoryRow {
  path: string;
  folder: string;
  title: string;
  content_md: string;
  version: number;
  updated_by: string;
  updated_at: number;
}

interface RevisionRow {
  id: string;
  prev_md: string | null;
  next_md: string | null;
  source_run_id: string | null;
  created_at: number;
}

interface ReferenceRow {
  file_path: string;
  source_run_id: string;
  created_at: number;
}

export const PROFILE_PATH = "PROFILE.md";
export const MEMORY_INDEX_PATH = "MEMORY.md";
export const SOUL_PATH = "SOUL.md";

const corePaths = [PROFILE_PATH, MEMORY_INDEX_PATH, SOUL_PATH];

export const normalizeMemoryPath = (raw: string): string => {
  const parts: string[] = [];
  for (const segment of raw.normalize("NFC").replaceAll("\\", "/").split("/")) {
    const part = segment.trim();
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) throw badRequest("记忆路径越界");
    } else {
      parts.push(part);
    }
  }
  const path = parts.join("/");
  if (!path || /[\p{Cc}:]/u.test(path)) throw badRequest("无效的记忆路径");
  return corePaths.find((name) => name.toLowerCase() === path.toLowerCase()) ?? path;
};

export const isProtectedMemory = (path: string) => corePaths.includes(normalizeMemoryPath(path));

const assertWritablePath = (path: string, actor: string) => {
  if (path === SOUL_PATH) throw badRequest("人格只能由主人在设置中保存");
  if (
    /%(?:25|2e|2f|5c)/i.test(path) ||
    /^vault\//i.test(path) ||
    (actor !== "user" && /^instructions\//i.test(path))
  )
    throw badRequest("不能修改此路径");
};

// A hand-created file must use a concrete path. Read and background-write
// callers may still use dot segments for aliases, but creation cannot silently
// collapse an empty or traversal segment into a different file.
const assertManualCreationPath = (raw: string) => {
  const source = raw.normalize("NFC").replaceAll("\\", "/");
  const parts = source.split("/");
  if (
    !source ||
    parts.some((part) => {
      const trimmed = part.trim();
      return !trimmed || trimmed === "." || trimmed === "..";
    }) ||
    /[\p{Cc}:]/u.test(source) ||
    /%/u.test(source)
  ) {
    throw badRequest("请在主题文件夹中新建文件");
  }
};

const SOURCE_PREFIX = "<!-- shiguang source:";

const stripAnnotation = (content: string): string =>
  content
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(SOURCE_PREFIX))
    .join("\n")
    .trimEnd();

export const withSourceAnnotation = (
  content: string,
  actor: string,
  runId: string | null,
  now: number,
): string => {
  const body = stripAnnotation(content);
  const label = runId ? `${actor} · ${runId}` : actor;
  return `${body}\n\n${SOURCE_PREFIX} ${label} at=${new Date(now).toISOString()} -->\n`;
};

export const parseSourceAnnotation = (content: string): MemorySource | null => {
  const line = content.split("\n").find((item) => item.trimStart().startsWith(SOURCE_PREFIX));
  if (!line) return null;
  const body = line.slice(line.indexOf(SOURCE_PREFIX) + SOURCE_PREFIX.length);
  const match = /^(.*?)\s+at=(\S+)\s*-->$/.exec(body.trim());
  if (!match) return null;
  const [actor = "", runId] = (match[1] ?? "").split(" · ");
  return {
    actor: actor || "unknown",
    run_id: runId ?? null,
    at: match[2] ?? new Date().toISOString(),
  };
};

const folderOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
};

const titleOf = (path: string, content: string): string => {
  const heading = markdownTitle(content, "");
  if (heading) return heading;
  const name = path.split("/").pop() ?? path;
  return name.replace(/\.md$/i, "");
};

const upsertMemoryFts = async (
  db: SqliteExecutor,
  path: string,
  title: string,
  content: string,
): Promise<void> => {
  await db.run(`DELETE FROM memory_fts WHERE path = ?`, path);
  await db.run(
    `INSERT INTO memory_fts (path, title, content) VALUES (?, ?, ?)`,
    path,
    title,
    content,
  );
};

const removeMemoryFts = async (db: SqliteExecutor, path: string): Promise<void> => {
  await db.run(`DELETE FROM memory_fts WHERE path = ?`, path);
};

const mapSummary = (row: {
  path: string;
  title: string;
  updated_at: number;
}): MemoryFileSummary => ({
  path: row.path,
  title: row.title,
  updated_at: toIso(row.updated_at)!,
});

const mapRevision = (row: RevisionRow): MemoryRevision => ({
  id: row.id,
  prev_md: row.prev_md,
  next_md: row.next_md,
  source_run_id: row.source_run_id,
  created_at: toIso(row.created_at)!,
});

export const listMemoryFiles = async (db: SqliteExecutor): Promise<MemoryFileSummary[]> => {
  const rows = await db.all<{ path: string; title: string; updated_at: number }>(
    `SELECT path, title, updated_at FROM memory_files ORDER BY folder, path`,
  );
  return rows.map(mapSummary);
};

export const hasPersonalMemory = async (db: SqliteExecutor) =>
  Boolean(
    await db.get(
      `SELECT 1 FROM memory_files
        WHERE updated_by != 'system' OR path NOT IN (?, ?, ?) OR (path = ? AND trim(content_md) NOT IN ('', trim(?)))
        UNION ALL SELECT 1 FROM memory_folders
        UNION ALL SELECT 1 FROM memory_revisions LIMIT 1`,
      PROFILE_PATH,
      MEMORY_INDEX_PATH,
      SOUL_PATH,
      PROFILE_PATH,
      DEFAULT_PROFILE_MD,
    ),
  );

const folderHasFiles = async (db: SqliteExecutor, name: string) =>
  Boolean(
    await db.get(
      `SELECT 1 FROM memory_files WHERE folder = ?
        OR (? = '其他' AND folder = '' AND path NOT IN (?, ?, ?)) LIMIT 1`,
      name,
      name,
      MEMORY_INDEX_PATH,
      PROFILE_PATH,
      SOUL_PATH,
    ),
  );

export const createMemoryFolder = async (db: SqliteExecutor, name: string, now: number) => {
  if (await folderHasFiles(db, name)) return false;
  return (
    (await db.runCounted(
      "INSERT OR IGNORE INTO memory_folders (name, created_at) VALUES (?, ?)",
      name,
      now,
    )) === 1
  );
};

export const deleteMemoryFolder = async (db: SqliteExecutor, name: string) => {
  if (await folderHasFiles(db, name)) return "nonempty";
  return (await db.runCounted("DELETE FROM memory_folders WHERE name = ?", name))
    ? "deleted"
    : "missing";
};

export const getMemoryTree = async (db: SqliteExecutor): Promise<MemoryTree> => {
  const rows = await db.all<{ path: string; folder: string; title: string; updated_at: number }>(
    `SELECT path, folder, title, updated_at FROM memory_files ORDER BY folder, path`,
  );
  const folders = new Map<string, MemoryFileSummary[]>();
  for (const { name } of await db.all<{ name: string }>("SELECT name FROM memory_folders")) {
    folders.set(name, []);
  }
  for (const row of rows) {
    if (isProtectedMemory(row.path) || /^instructions\//i.test(row.path)) continue;
    const name = row.folder || "其他";
    const files = folders.get(name) ?? [];
    files.push(mapSummary(row));
    folders.set(name, files);
  }
  return {
    core_index_path: MEMORY_INDEX_PATH,
    profile_path: PROFILE_PATH,
    folders: [...folders.entries()]
      .sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
      .map(([name, files]) => ({ name, files })),
  };
};

export const searchMemoryFiles = async (
  db: SqliteExecutor,
  input: { q: string; folder?: string; limit?: number; ftsVirtual: boolean },
): Promise<MemorySearchHit[]> => {
  const query = input.q.trim();
  if (!query) return [];
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);

  let rows: MemoryRow[] = [];
  if (input.ftsVirtual && isFtsQueryUsable(query)) {
    try {
      const params: SqliteValue[] = [ftsPhrase(query)];
      let sql = `SELECT m.* FROM memory_files m
                  WHERE m.path IN (SELECT path FROM memory_fts WHERE memory_fts MATCH ?)`;
      if (input.folder) {
        sql += ` AND m.folder = ?`;
        params.push(input.folder);
      }
      sql += ` ORDER BY m.updated_at DESC LIMIT ?`;
      params.push(limit);
      rows = await db.all<MemoryRow>(sql, ...params);
    } catch (error) {
      const { createLogger, redactValue } = await import("../../lib/logger");
      createLogger({ correlationId: `fts_${crypto.randomUUID()}` }).warn("memory.fts_fallback", {
        errorCategory: "storage_sqlite",
        detail: "memory FTS search failed, falling back to LIKE",
        meta: { error: redactValue(error) },
      });
    }
  }
  if (rows.length === 0) {
    const like = `%${query.replaceAll(/[%_\\]/g, "\\$&")}%`;
    const params: SqliteValue[] = [like, like, like];
    let sql = `SELECT * FROM memory_files
                WHERE (title LIKE ? ESCAPE '\\' OR content_md LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\')`;
    if (input.folder) {
      sql += ` AND folder = ?`;
      params.push(input.folder);
    }
    sql += ` ORDER BY updated_at DESC LIMIT ?`;
    params.push(limit);
    rows = await db.all<MemoryRow>(sql, ...params);
  }
  return rows.map((row) => ({
    path: row.path,
    folder: row.folder,
    title: row.title,
    snippet: truncate(stripAnnotation(row.content_md), 180),
    updated_at: toIso(row.updated_at)!,
  }));
};

export const getMemoryRow = async (db: SqliteExecutor, path: string): Promise<MemoryRow | null> =>
  (await db.get<MemoryRow>(
    `SELECT * FROM memory_files WHERE path = ?`,
    normalizeMemoryPath(path),
  )) ?? null;

// Keep profile and index data separate from the Chat persona. No per-session cache.
export const readMemoryContext = async (db: SqliteExecutor, usage: "chat" | "briefing") => {
  const [profile, index, soul] = await Promise.all([
    readProfile(db),
    getMemoryRow(db, MEMORY_INDEX_PATH),
    usage === "chat" ? getMemoryRow(db, SOUL_PATH) : null,
  ]);
  return {
    profile_version: profile.version,
    profile: formatProfileContext(profile),
    memory_index: limitContext(
      stripAnnotation(index?.content_md ?? ""),
      usage === "chat" ? 4500 : 2000,
    ),
    soul: soul ? limitContext(stripAnnotation(soul.content_md), 3500) : null,
  };
};

export const ensureSoulFile = async (db: SqliteExecutor, now: number): Promise<MemoryFile> => {
  const existing = await getMemoryFile(db, SOUL_PATH);
  if (existing) return existing;
  if (await db.get("SELECT 1 FROM memory_revisions WHERE file_path = ? LIMIT 1", SOUL_PATH)) {
    throw notFound("已有修订的人格文件缺失");
  }
  const inserted = await db.runCounted(
    `INSERT OR IGNORE INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
     VALUES (?, '', 'SOUL', ?, 1, 'system', ?)`,
    SOUL_PATH,
    DEFAULT_SOUL_MD,
    now,
  );
  if (inserted) await upsertMemoryFts(db, SOUL_PATH, "SOUL", DEFAULT_SOUL_MD);
  return (await getMemoryFile(db, SOUL_PATH))!;
};

export const getMemoryFile = async (
  db: SqliteExecutor,
  path: string,
): Promise<MemoryFile | null> => {
  path = normalizeMemoryPath(path);
  const row = await getMemoryRow(db, path);
  if (!row) return null;
  const revisions = (
    await db.all<RevisionRow>(
      `SELECT id, prev_md, next_md, source_run_id, created_at
         FROM memory_revisions WHERE file_path = ? ORDER BY created_at DESC LIMIT 10`,
      path,
    )
  ).map(mapRevision);
  return {
    path: row.path,
    folder: row.folder,
    title: row.title,
    content_md: row.content_md,
    version: row.version,
    updated_by: row.updated_by,
    updated_at: toIso(row.updated_at)!,
    source: parseSourceAnnotation(row.content_md),
    references: await listMemoryReferences(db, path),
    revisions,
  };
};

export const recordMemoryReference = async (
  db: SqliteExecutor,
  path: string,
  sourceRunId: string,
  now: number,
): Promise<void> => {
  await db.run(
    `INSERT OR IGNORE INTO memory_references (id, file_path, source_run_id, created_at)
     VALUES (?, ?, ?, ?)`,
    newId("ref"),
    normalizeMemoryPath(path),
    sourceRunId,
    now,
  );
};

export const listMemoryReferences = async (
  db: SqliteExecutor,
  path: string,
): Promise<MemoryReference[]> => {
  const rows = await db.all<ReferenceRow>(
    `SELECT file_path, source_run_id, created_at FROM memory_references
      WHERE file_path = ? ORDER BY created_at DESC LIMIT 20`,
    normalizeMemoryPath(path),
  );
  return rows.map((row) => ({
    run_id: row.source_run_id,
    created_at: toIso(row.created_at)!,
  }));
};

const insertRevision = async (
  db: SqliteExecutor,
  path: string,
  prev: string | null,
  next: string | null,
  sourceRunId: string | null,
  now: number,
): Promise<void> => {
  await db.run(
    `INSERT INTO memory_revisions (id, file_path, prev_md, next_md, source_run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    newId("rev"),
    path,
    prev,
    next,
    sourceRunId,
    now,
  );
};

export interface MemoryWriteOp {
  path: string;
  content_md: string;
  title?: string;
  expected_version?: number | null;
  requireBaselineForExisting?: boolean;
}

// The caller supplies a transaction covering the file, search index and revision.
const persistMemoryFile = async (
  db: SqliteExecutor,
  existing: MemoryRow | null,
  op: MemoryWriteOp,
  actor: string,
  sourceRunId: string | null,
  now: number,
): Promise<number | null> => {
  const { path } = op;
  const next = withSourceAnnotation(op.content_md, actor, sourceRunId, now);
  if (isProtectedMemory(path)) validateCoreMarkdown(path, next);
  const title = op.title ?? titleOf(path, next);
  let version: number;
  if (existing) {
    const changed = await db.runCounted(
      `UPDATE memory_files
          SET content_md = ?, title = ?, version = version + 1, updated_by = ?, updated_at = ?
        WHERE path = ? AND version = ?`,
      next,
      title,
      actor,
      now,
      path,
      existing.version,
    );
    if (!changed) return null;
    version = existing.version + 1;
  } else {
    // Recreating a deleted path must not make an old version valid again.
    const history = await db.get<{ writes: number }>(
      `SELECT COUNT(*) AS writes FROM memory_revisions WHERE file_path = ? AND next_md IS NOT NULL`,
      path,
    );
    version = (history?.writes ?? 0) + 1;
    const created = await db.runCounted(
      `INSERT INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(path) DO NOTHING`,
      path,
      folderOf(path),
      title,
      next,
      version,
      actor,
      now,
    );
    if (!created) return null;
  }
  await upsertMemoryFts(db, path, title, next);
  await insertRevision(db, path, existing?.content_md ?? null, next, sourceRunId, now);
  return version;
};

interface OwnerSave {
  contentMd: string;
  expectedVersion: number;
}

export const saveSoulByUser = (db: SqliteExecutor, input: OwnerSave, now: number) =>
  saveOwnedFile(db, { ...input, path: SOUL_PATH }, now);

export const saveMemoryFileByUser = async (
  db: SqliteExecutor,
  input: OwnerSave & { path: string },
  now: number,
) => {
  if (input.expectedVersion === 0) assertManualCreationPath(input.path);
  const path = normalizeMemoryPath(input.path);
  assertWritablePath(path, "user");
  return saveOwnedFile(db, { ...input, path }, now);
};

const saveOwnedFile = async (
  db: SqliteExecutor,
  input: OwnerSave & { path: string },
  now: number,
): Promise<{ file: MemoryFile } | { conflict: MemoryFile }> => {
  const { path, expectedVersion } = input;
  const row = await getMemoryRow(db, path);
  if (!row) {
    if (expectedVersion !== 0) throw notFound("记忆文件不存在");
    const folder = folderOf(path);
    if (!folder || /^instructions\//i.test(path) || path.includes("//")) {
      throw badRequest("请在主题文件夹中新建文件");
    }
    if (
      !(await db.get("SELECT 1 FROM memory_folders WHERE name = ?", folder)) &&
      !(await folderHasFiles(db, folder))
    ) {
      throw notFound("文件夹不存在");
    }
  }
  // An explicit user save claims the revision even if only the source changed.
  const written =
    (row?.version ?? 0) === expectedVersion &&
    (await persistMemoryFile(db, row, { path, content_md: input.contentMd }, "user", null, now));
  const file = await getMemoryFile(db, path);
  if (!file) throw notFound("记忆文件不存在");
  return written ? { file } : { conflict: file };
};

// History in getMemoryFile is capped for display. Owner corrections have no such expiry.
const wasRemovedByOwner = async (db: SqliteExecutor, path: string, text: string) => {
  const revisions = await db.all<{ prev_md: string; next_md: string }>(
    `SELECT prev_md, next_md FROM memory_revisions
      WHERE file_path = ? AND prev_md IS NOT NULL AND instr(next_md, ?) > 0`,
    path,
    SOURCE_PREFIX + " user ",
  );
  return revisions.some(({ prev_md, next_md }) => removedCoreEntry(prev_md, next_md, text));
};

export interface MemoryAppendOp {
  path: string;
  expected_version: number;
  append: CoreAppend;
}

// Constructed by the server, never obtained from a tool's arguments.
export interface MemoryWriteContext {
  actor: string;
  sourceRunId: string | null;
  now: number;
  firstMeetingPending?: boolean;
}

type WriteResult = MemoryWriteOutcome & { file?: MemoryFile };

const writeConflict = async (
  db: SqliteExecutor,
  path: string,
  expected: number | null,
): Promise<WriteResult> => {
  const file = isProtectedMemory(path) ? await getMemoryFile(db, path) : null;
  const current = file ?? (await getMemoryRow(db, path));
  return {
    status: "conflict",
    path,
    version: current?.version ?? 0,
    expected_version: expected,
    ...(file && { file }),
  };
};

export const writeMemoryFile = async (
  db: SqliteExecutor,
  input: MemoryWriteOp | MemoryAppendOp,
  ...args: [context: MemoryWriteContext] | [actor: string, sourceRunId: string | null, now: number]
): Promise<WriteResult> => {
  const context: MemoryWriteContext =
    args.length === 1 ? args[0] : { actor: args[0], sourceRunId: args[1], now: args[2] };
  const { actor, sourceRunId, now } = context;
  const expected = input.expected_version ?? null;
  if (actor === "user" && expected === 0) assertManualCreationPath(input.path);
  const path = normalizeMemoryPath(input.path);
  assertWritablePath(path, actor);
  const existing = await getMemoryRow(db, path);
  const missingBaseline =
    expected === null &&
    existing &&
    (isProtectedMemory(path) ||
      actor === "dreaming" ||
      ("requireBaselineForExisting" in input && input.requireBaselineForExisting) ||
      (actor === "agent" && existing.updated_by === "user"));
  if (missingBaseline || (expected !== null && expected !== existing?.version)) {
    return writeConflict(db, path, expected);
  }
  if (
    path === PROFILE_PATH &&
    (actor === "dreaming" || actor === "import") &&
    context.firstMeetingPending !== false
  ) {
    throw badRequest("初见完成前不能在后台整理画像");
  }
  let op: MemoryWriteOp;
  if ("append" in input) {
    if (!existing || "content_md" in input || (actor !== "agent" && actor !== "dreaming")) {
      throw badRequest("不允许追加此记忆");
    }
    if (!sourceRunId || /[\s\p{Cc}<>]/u.test(sourceRunId)) {
      throw badRequest("追加记忆需要可追溯的来源");
    }
    const body = stripAnnotation(existing.content_md);
    const next = appendCoreEntry(path, body, input.append);
    if (next !== body && (await wasRemovedByOwner(db, path, input.append.text))) {
      throw badRequest("不能恢复主人已修正或删除的内容");
    }
    op = { path, content_md: next };
  } else {
    if (isProtectedMemory(path) && (actor !== "user" || !existing)) {
      throw badRequest("核心记忆只允许主人整篇保存");
    }
    op = { ...input, path };
  }
  if (
    actor !== "user" &&
    existing &&
    stripAnnotation(existing.content_md) === stripAnnotation(op.content_md)
  ) {
    return { status: "unchanged", path, version: existing.version };
  }
  const version = await persistMemoryFile(db, existing, op, actor, sourceRunId, now);
  if (version === null) return writeConflict(db, path, expected);
  return { status: "written", path, version };
};

export type MemoryDeleteOutcome =
  | { status: "deleted"; path: string }
  | { status: "missing"; path: string }
  | { status: "conflict"; path: string; version: number; expected_version: number };

export const deleteMemoryFile = async (
  db: SqliteExecutor,
  path: string,
  actor: string,
  sourceRunId: string | null,
  now: number,
  expectedVersion: number,
): Promise<MemoryDeleteOutcome> => {
  path = normalizeMemoryPath(path);
  if (isProtectedMemory(path)) {
    throw badRequest("核心记忆文件不能删除，可以编辑");
  }
  assertWritablePath(path, actor);
  const existing = await getMemoryRow(db, path);
  if (!existing) return { status: "missing", path };
  if (existing.version !== expectedVersion) {
    return {
      status: "conflict",
      path,
      version: existing.version,
      expected_version: expectedVersion,
    };
  }
  const deleted = await db.runCounted(
    `DELETE FROM memory_files WHERE path = ? AND version = ?`,
    path,
    expectedVersion,
  );
  if (!deleted) {
    const current = await getMemoryRow(db, path);
    if (!current) return { status: "missing", path };
    return {
      status: "conflict",
      path,
      version: current.version,
      expected_version: expectedVersion,
    };
  }
  await removeMemoryFts(db, path);
  await insertRevision(db, path, existing.content_md, null, sourceRunId, now);
  return { status: "deleted", path };
};

export const memoryRevisionsForRun = async (
  db: SqliteExecutor,
  runId: string,
): Promise<Array<{ path: string; prev_md: string | null; next_md: string | null }>> => {
  const rows = await db.all<{
    file_path: string;
    prev_md: string | null;
    next_md: string | null;
  }>(
    `SELECT file_path, prev_md, next_md FROM memory_revisions
      WHERE source_run_id = ? ORDER BY created_at`,
    runId,
  );
  return rows.map((row) => ({ path: row.file_path, prev_md: row.prev_md, next_md: row.next_md }));
};

export const latestRevisionTimestampForRun = async (
  db: SqliteExecutor,
  runId: string,
): Promise<number | null> => {
  const row = await db.get<{ created_at: number | null }>(
    `SELECT MAX(created_at) AS created_at FROM memory_revisions WHERE source_run_id = ?`,
    runId,
  );
  return row?.created_at ?? null;
};
