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
  const entries = await db.all<{
    id: string;
    at: number;
    happened_at: number | null;
    content: string;
    root_id: string | null;
    thread_title: string | null;
  }>(
    `SELECT e.id, e.created_at AS at, e.happened_at, e.content, e.root_id,
            t.title AS thread_title
       FROM stream_entries e
       LEFT JOIN stream_threads t ON t.id = e.thread_id AND t.deleted_at IS NULL
      WHERE e.deleted_at IS NULL AND e.created_at >= ?
        AND (e.created_at > ? OR e.id NOT IN (SELECT value FROM json_each(?)))
      ORDER BY e.created_at, e.id LIMIT 200`,
    stream.at,
    stream.at,
    JSON.stringify(stream.ids),
  );
  const entryIds = entries.map((e) => e.id);
  const tagsByEntry = new Map<string, string[]>();
  const attachmentsByEntry = new Map<string, string[]>();
  if (entryIds.length > 0) {
    const entryIdsJson = JSON.stringify(entryIds);
    const tagRows = await db.all<{ entry_id: string; name: string }>(
      `SELECT et.entry_id, tg.name
         FROM stream_entry_tags et
         JOIN stream_tags tg ON tg.id = et.tag_id
        WHERE et.entry_id IN (SELECT value FROM json_each(?))`,
      entryIdsJson,
    );
    for (const row of tagRows) {
      const list = tagsByEntry.get(row.entry_id) ?? [];
      list.push(row.name);
      tagsByEntry.set(row.entry_id, list);
    }
    const attachRows = await db.all<{
      entry_id: string;
      kind: string;
      filename: string | null;
      title: string | null;
      domain: string | null;
      duration_ms: number | null;
    }>(
      `SELECT entry_id, kind, filename, title, domain, duration_ms
         FROM stream_attachments
        WHERE entry_id IN (SELECT value FROM json_each(?))`,
      entryIdsJson,
    );
    for (const row of attachRows) {
      const label =
        row.kind === "link"
          ? `[链接] ${row.title || row.domain || ""}`.trim()
          : row.kind === "audio"
            ? `[语音${row.duration_ms !== null ? ` ${Math.max(1, Math.round(row.duration_ms / 1000))}s` : ""}]`
            : row.kind === "file"
              ? `[文件] ${row.filename || ""}`.trim()
              : `[图片]`;
      const list = attachmentsByEntry.get(row.entry_id) ?? [];
      list.push(label);
      attachmentsByEntry.set(row.entry_id, list);
    }
  }
  const runs = await db.all<{
    id: string;
    at: number;
    task_id: string;
    title: string;
    summary: string;
  }>(
    `SELECT r.id, r.updated_at AS at, r.task_id, t.title,
            json_extract(r.conclusion_json, '$.summary') AS summary
       FROM task_runs r JOIN tasks t ON t.id = r.task_id
      WHERE r.session_kind = 'task' AND r.updated_at >= ?
        AND (r.updated_at > ? OR r.id NOT IN (SELECT value FROM json_each(?)))
        AND CASE WHEN json_valid(r.conclusion_json)
                 THEN trim(json_extract(r.conclusion_json, '$.summary')) <> '' ELSE 0 END
      ORDER BY r.updated_at, r.id LIMIT 20`,
    tasks.at,
    tasks.at,
    JSON.stringify(tasks.ids),
  );
  return {
    newEntries: entries.map(({ at, happened_at, ...entry }) => ({
      ...entry,
      created_at: toIso(at)!,
      happened_at: toIso(happened_at || at)!,
      tags: tagsByEntry.get(entry.id) ?? [],
      attachment_summaries: attachmentsByEntry.get(entry.id) ?? [],
    })),
    taskConclusions: runs.map((row) => ({
      taskId: row.task_id,
      runId: row.id,
      title: row.title,
      text: truncate(row.summary, 400),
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
