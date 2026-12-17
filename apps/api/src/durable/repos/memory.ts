import type {
  MemoryFile,
  MemoryFileSummary,
  MemoryReference,
  MemoryRevision,
  MemorySource,
  MemoryTree,
  MemoryWriteOutcome,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { markdownTitle } from "../../lib/text";
import type { SqliteExecutor } from "../sqlite";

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

export const MEMORY_INDEX_PATH = "MEMORY.md";
export const INSTRUCTIONS_PATH = "instructions/instructions.md";

const SOURCE_PREFIX = "<!-- shiguang source:";

/**
 * The source annotation lives in the body, so it can never drift away from
 * the content it describes. One annotation per file: the current writer.
 */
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

export const seedMemoryFiles = async (db: SqliteExecutor, now: number): Promise<void> => {
  const memoryIndex = `# 记忆索引

> 这是「拾光」的长期记忆总目录，由夜间 Dreaming 增量维护，你随时可以手动修改。

## 关于我
- （等待第一次整理）

## 长期关注
- （尚未归纳）

## 重要的人与事
- （尚未归纳）
`;
  const instructions = `# 助手行为准则

- 你是用户长期共处的个人智能体，语气克制、具体、像一位可靠的朋友。
- 默认安静：定时器或 Dreaming 醒来时，如果没有真正值得打扰用户的事，调用 report_result 结束并把「给用户看的话」留空，不发废话。
- 时光回廊是只读事实源，绝不修改、删除或「美化」用户的原始记录。
- 对外发邮件等真实副作用必须走 send_email，它会先生成审批卡交给用户批准，绝不擅自执行。
- 写入记忆时保持精炼，只沉淀长期有效的偏好、关系、项目与结论，不抄流水账。
- 回答时优先引用记忆和回廊中的具体事实，而不是泛泛而谈。
`;
  const rows: Array<[string, string]> = [
    [MEMORY_INDEX_PATH, memoryIndex],
    [INSTRUCTIONS_PATH, instructions],
  ];
  for (const [path, content] of rows) {
    await db.run(
      `INSERT OR IGNORE INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 1, 'system', ?)`,
      path,
      folderOf(path),
      titleOf(path, content),
      content,
      now,
    );
  }
};

export const listMemoryFiles = async (db: SqliteExecutor): Promise<MemoryFileSummary[]> => {
  const rows = await db.all<{ path: string; title: string; updated_at: number }>(
    `SELECT path, title, updated_at FROM memory_files ORDER BY folder, path`,
  );
  return rows.map(mapSummary);
};

export const getMemoryTree = async (db: SqliteExecutor): Promise<MemoryTree> => {
  const rows = await db.all<{ path: string; folder: string; title: string; updated_at: number }>(
    `SELECT path, folder, title, updated_at FROM memory_files ORDER BY folder, path`,
  );
  const folders = new Map<string, MemoryFileSummary[]>();
  for (const row of rows) {
    if (row.path === MEMORY_INDEX_PATH) continue;
    const name = row.folder || "其他";
    const files = folders.get(name) ?? [];
    files.push(mapSummary(row));
    folders.set(name, files);
  }
  return {
    core_index_path: MEMORY_INDEX_PATH,
    folders: [...folders.entries()]
      .sort(([a], [b]) => {
        if (a === "instructions") return -1;
        if (b === "instructions") return 1;
        return a.localeCompare(b, "zh-CN");
      })
      .map(([name, files]) => ({ name, files })),
  };
};

export const getMemoryRow = async (
  db: SqliteExecutor,
  path: string,
): Promise<MemoryRow | null> =>
  (await db.get<MemoryRow>(`SELECT * FROM memory_files WHERE path = ?`, path)) ?? null;

export const getMemoryFile = async (
  db: SqliteExecutor,
  path: string,
): Promise<MemoryFile | null> => {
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

/** Remember that a run pulled this file into its context. */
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
    path,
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
    path,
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

export const saveMemoryFileByUser = async (
  db: SqliteExecutor,
  input: { path: string; contentMd: string; expectedVersion: number },
  now: number,
): Promise<{ file: MemoryFile } | { conflict: MemoryFile }> => {
  const row = await getMemoryRow(db, input.path);
  if (!row) throw new Error("记忆文件不存在");
  if (row.version !== input.expectedVersion) {
    return { conflict: (await getMemoryFile(db, input.path))! };
  }
  const next = withSourceAnnotation(input.contentMd, "user", null, now);
  const changed = await db.runCounted(
    `UPDATE memory_files
        SET content_md = ?, title = ?, version = version + 1, updated_by = 'user', updated_at = ?
      WHERE path = ? AND version = ?`,
    next,
    titleOf(input.path, next),
    now,
    input.path,
    input.expectedVersion,
  );
  if (changed === 0) {
    return { conflict: (await getMemoryFile(db, input.path))! };
  }
  await insertRevision(db, input.path, row.content_md, next, null, now);
  return { file: (await getMemoryFile(db, input.path))! };
};

export interface MemoryWriteOp {
  path: string;
  content_md: string;
  title?: string;
  /**
   * Version the writer based its content on. When provided and no longer
   * current, the write is refused so a newer edit is never silently lost.
   */
  expected_version?: number | null;
}

export const writeMemoryFileByAgent = async (
  db: SqliteExecutor,
  op: MemoryWriteOp,
  actor: string,
  sourceRunId: string | null,
  now: number,
): Promise<MemoryWriteOutcome> => {
  const existing = await getMemoryRow(db, op.path);
  const expected = op.expected_version ?? null;
  if (existing) {
    if (expected !== null && existing.version !== expected) {
      return {
        status: "conflict",
        path: op.path,
        version: existing.version,
        expected_version: expected,
      };
    }
    if (stripAnnotation(existing.content_md) === stripAnnotation(op.content_md)) {
      return { status: "unchanged", path: op.path, version: existing.version };
    }
    const next = withSourceAnnotation(op.content_md, actor, sourceRunId, now);
    const updated = await db.runCounted(
      `UPDATE memory_files
          SET content_md = ?, title = ?, version = version + 1, updated_by = ?, updated_at = ?
        WHERE path = ? AND version = ?`,
      next,
      op.title ?? titleOf(op.path, next),
      actor,
      now,
      op.path,
      existing.version,
    );
    if (updated === 0) {
      const current = await getMemoryRow(db, op.path);
      return {
        status: "conflict",
        path: op.path,
        version: current?.version ?? 0,
        expected_version: expected,
      };
    }
    await insertRevision(db, op.path, existing.content_md, next, sourceRunId, now);
    return { status: "written", path: op.path, version: existing.version + 1 };
  }
  if (expected !== null) {
    // The file was removed after the writer read it.
    return { status: "conflict", path: op.path, version: 0, expected_version: expected };
  }
  const next = withSourceAnnotation(op.content_md, actor, sourceRunId, now);
  await db.run(
    `INSERT INTO memory_files (path, folder, title, content_md, version, updated_by, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
    op.path,
    folderOf(op.path),
    op.title ?? titleOf(op.path, next),
    next,
    actor,
    now,
  );
  await insertRevision(db, op.path, null, next, sourceRunId, now);
  return { status: "written", path: op.path, version: 1 };
};

export type MemoryDeleteOutcome =
  | { status: "deleted"; path: string }
  | { status: "missing"; path: string }
  | {
      status: "conflict";
      path: string;
      version: number;
      expected_version: number;
    };

export const deleteMemoryFile = async (
  db: SqliteExecutor,
  path: string,
  actor: string,
  sourceRunId: string | null,
  now: number,
  expectedVersion?: number | null,
): Promise<MemoryDeleteOutcome> => {
  const existing = await getMemoryRow(db, path);
  if (!existing) return { status: "missing", path };
  if (
    expectedVersion !== undefined &&
    expectedVersion !== null &&
    existing.version !== expectedVersion
  ) {
    return {
      status: "conflict",
      path,
      version: existing.version,
      expected_version: expectedVersion,
    };
  }
  await db.run(`DELETE FROM memory_files WHERE path = ?`, path);
  await insertRevision(db, path, existing.content_md, null, sourceRunId, now);
  void actor;
  return { status: "deleted", path };
};

export const hasMemoryFile = async (db: SqliteExecutor, path: string): Promise<boolean> =>
  Boolean(await getMemoryRow(db, path));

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
