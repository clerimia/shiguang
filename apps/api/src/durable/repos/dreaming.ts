import { toIso } from "@shiguang/shared";
import { truncate } from "../../lib/text";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";
import { getConfigRow, getSettingNumber, setConfig } from "./settings";

// IDs need not be monotonic: another record may arrive in the last millisecond
// of a full batch. Remember only the IDs already covered at that timestamp.
type Cursor = { at: number; ids: string[] };
export type DreamingProgress = { stream: Cursor; tasks: Cursor };
const KEY = "dreaming_progress";

const progressFor = async (db: SqliteExecutor): Promise<DreamingProgress> => {
  const row = await getConfigRow(db, KEY);
  if (row) return JSON.parse(row.value_json) as DreamingProgress;
  // Legacy readers used a strict `>` comparison for both sources.
  const at = (await getSettingNumber(db, "dreaming_watermark")) + 1;
  return { stream: { at, ids: [] }, tasks: { at, ids: [] } };
};

const merge = (current: Cursor, next: Cursor): Cursor => {
  if (current.at !== next.at) return current.at > next.at ? current : next;
  return { at: current.at, ids: [...new Set([...current.ids, ...next.ids])] };
};

const covered = (cursor: Cursor, rows: { id: string; at: number }[]): Cursor => {
  const last = rows.at(-1);
  if (!last) return cursor;
  return merge(cursor, {
    at: last.at,
    ids: rows.filter((row) => row.at === last.at).map((row) => row.id),
  });
};

export const readDreamingBatch = async (db: SqliteExecutor) => {
  const { stream, tasks } = await progressFor(db);
  const entries = await db.all<{ id: string; at: number; content: string; root_id: string | null }>(
    `SELECT id, created_at AS at, content, root_id FROM stream_entries
     WHERE deleted_at IS NULL AND created_at >= ?
       AND (created_at > ? OR id NOT IN (SELECT value FROM json_each(?)))
     ORDER BY created_at, id LIMIT 200`,
    stream.at, stream.at, JSON.stringify(stream.ids),
  );
  const runs = await db.all<{ id: string; at: number; task_id: string; title: string; summary: string }>(
    `SELECT r.id, r.updated_at AS at, r.task_id, t.title,
            json_extract(r.conclusion_json, '$.summary') AS summary
       FROM task_runs r JOIN tasks t ON t.id = r.task_id
      WHERE r.session_kind = 'task' AND r.updated_at >= ?
        AND (r.updated_at > ? OR r.id NOT IN (SELECT value FROM json_each(?)))
        AND CASE WHEN json_valid(r.conclusion_json)
                 THEN trim(json_extract(r.conclusion_json, '$.summary')) <> '' ELSE 0 END
      ORDER BY r.updated_at, r.id LIMIT 20`,
    tasks.at, tasks.at, JSON.stringify(tasks.ids),
  );
  return {
    newEntries: entries.map(({ at, ...entry }) => ({ ...entry, created_at: toIso(at)! })),
    taskConclusions: runs.map((row) => ({
      taskId: row.task_id, runId: row.id, title: row.title, text: truncate(row.summary, 400),
    })),
    progress: { stream: covered(stream, entries), tasks: covered(tasks, runs) },
  };
};

// Overlapping manual and scheduled runs may finish in either order.
export const confirmDreamingBatch = (db: SqliteDatabase, batch: DreamingProgress, now: number) =>
  db.transaction(async (tx) => {
    const current = await progressFor(tx);
    const next = {
      stream: merge(current.stream, batch.stream),
      tasks: merge(current.tasks, batch.tasks),
    };
    await setConfig(tx, KEY, JSON.stringify(next), false, now);
  });
