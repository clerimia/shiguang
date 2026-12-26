import { newId, toIso, type ThreadDetail, type ThreadSummary } from "@shiguang/shared";
import { truncate } from "../../lib/text";
import { hydrateMoments, type MomentRow } from "./moment-reads";
import { rebuildMomentFts } from "./moment-index";
import type { SqliteExecutor } from "../sqlite";

interface ThreadRow {
  id: string;
  title: string;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

const rebuildThreadMomentsFts = async (db: SqliteExecutor, threadId: string): Promise<void> => {
  const entries = await db.all<{ id: string }>(
    `SELECT id FROM moments WHERE thread_id = ? AND deleted_at IS NULL`,
    threadId,
  );
  for (const moment of entries) await rebuildMomentFts(db, moment.id);
};

export const resolveOrCreateThreadId = async (
  db: SqliteExecutor,
  threadId: string | undefined,
  threadTitle: string | undefined,
  now: number,
): Promise<string | null> => {
  if (threadId) {
    const existing = await db.get<{ id: string }>(
      `SELECT id FROM threads WHERE id = ? AND deleted_at IS NULL`,
      threadId,
    );
    return existing?.id ?? null;
  }
  const cleanTitle = threadTitle?.trim();
  if (!cleanTitle) return null;
  const existingByTitle = await db.get<{ id: string }>(
    `SELECT id FROM threads WHERE title = ? AND deleted_at IS NULL LIMIT 1`,
    cleanTitle,
  );
  if (existingByTitle) {
    await db.run(`UPDATE threads SET updated_at = ? WHERE id = ?`, now, existingByTitle.id);
    return existingByTitle.id;
  }
  const createdId = newId("thr");
  await db.run(
    `INSERT INTO threads (id, title, deleted_at, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?)`,
    createdId,
    cleanTitle,
    now,
    now,
  );
  return createdId;
};

interface ThreadSummaryRow extends ThreadRow {
  moment_count: number;
  latest_happened_at: number | null;
  latest_content: string | null;
}

// Count via the thread index; fetch only the winning moment's body, even for long threads.
const threadSummarySql = `
  SELECT t.*, COUNT(e.happened_at) AS moment_count, MAX(e.happened_at) AS latest_happened_at,
         (SELECT content FROM moments
           WHERE thread_id = t.id AND deleted_at IS NULL
           ORDER BY happened_at DESC, id DESC LIMIT 1) AS latest_content
    FROM threads t
    LEFT JOIN moments e ON e.thread_id = t.id AND e.deleted_at IS NULL
   WHERE t.deleted_at IS NULL`;

const mapThreadSummary = (row: ThreadSummaryRow): ThreadSummary => ({
  id: row.id,
  title: row.title,
  moment_count: Number(row.moment_count),
  latest_happened_at: row.latest_happened_at ? toIso(row.latest_happened_at) : null,
  latest_preview: truncate((row.latest_content ?? "").replace(/\s+/g, " ").trim(), 100),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const getThreadSummary = async (db: SqliteExecutor, id: string): Promise<ThreadSummary | null> => {
  const row = await db.get<ThreadSummaryRow>(
    `${threadSummarySql} AND t.id = ? GROUP BY t.rowid`,
    id,
  );
  return row ? mapThreadSummary(row) : null;
};

export const listThreads = async (db: SqliteExecutor): Promise<ThreadSummary[]> => {
  const rows = await db.all<ThreadSummaryRow>(
    `${threadSummarySql} GROUP BY t.rowid ORDER BY t.updated_at DESC, t.created_at DESC`,
  );
  const summaries = rows.map(mapThreadSummary);
  summaries.sort((a, b) => {
    const aMs = a.latest_happened_at ? Date.parse(a.latest_happened_at) : Date.parse(a.updated_at);
    const bMs = b.latest_happened_at ? Date.parse(b.latest_happened_at) : Date.parse(b.updated_at);
    return bMs - aMs;
  });
  return summaries;
};

export const createThread = async (
  db: SqliteExecutor,
  title: string,
  now: number,
): Promise<ThreadSummary> => {
  const id = newId("thr");
  await db.run(
    `INSERT INTO threads (id, title, deleted_at, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?)`,
    id,
    title.trim(),
    now,
    now,
  );
  return (await getThreadSummary(db, id))!;
};

export const getThreadDetail = async (
  db: SqliteExecutor,
  threadId: string,
): Promise<ThreadDetail | null> => {
  const thread = await getThreadSummary(db, threadId);
  if (!thread) return null;
  const momentRows = await db.all<MomentRow>(
    `SELECT * FROM moments
      WHERE thread_id = ? AND deleted_at IS NULL
      ORDER BY happened_at ASC, id ASC`,
    threadId,
  );
  return {
    thread,
    items: await hydrateMoments(db, momentRows),
  };
};

export const renameThread = async (
  db: SqliteExecutor,
  threadId: string,
  title: string,
  now: number,
): Promise<ThreadSummary | null> => {
  const row = await db.get<ThreadRow>(
    `SELECT * FROM threads WHERE id = ? AND deleted_at IS NULL`,
    threadId,
  );
  if (!row) return null;
  await db.run(
    `UPDATE threads SET title = ?, updated_at = ? WHERE id = ?`,
    title.trim(),
    now,
    threadId,
  );
  await rebuildThreadMomentsFts(db, threadId);
  return getThreadSummary(db, threadId);
};

export const deleteThread = async (
  db: SqliteExecutor,
  threadId: string,
  now: number,
): Promise<boolean> => {
  const row = await db.get<ThreadRow>(
    `SELECT * FROM threads WHERE id = ? AND deleted_at IS NULL`,
    threadId,
  );
  if (!row) return false;
  const linkedMoments = await db.all<{ id: string }>(
    `SELECT id FROM moments WHERE thread_id = ? AND deleted_at IS NULL`,
    threadId,
  );
  // Removing a thread only releases its members.
  await db.run(
    `UPDATE moments SET thread_id = NULL, updated_at = ? WHERE thread_id = ?`,
    now,
    threadId,
  );
  await db.run(
    `UPDATE threads SET deleted_at = ?, updated_at = ? WHERE id = ?`,
    now,
    now,
    threadId,
  );
  for (const moment of linkedMoments) await rebuildMomentFts(db, moment.id);
  return true;
};
