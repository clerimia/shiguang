import { toIso } from "@shiguang/shared";
import {
  DREAMING_PROGRESS_KEY,
  coveredDreamingCursor,
  mergeDreamingProgress,
  parseDreamingProgress,
  type DreamingProgress,
} from "../../domains/daily";
import { truncate } from "../../lib/text";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";

export type { DreamingProgress };

export interface DreamingConfigPort {
  getConfigRow(db: SqliteExecutor, key: string): Promise<{ value_json: string } | null>;
  setConfig(
    db: SqliteExecutor,
    key: string,
    valueJson: string,
    encrypted: boolean,
    now: number,
  ): Promise<void>;
}

const progressFor = async (
  db: SqliteExecutor,
  config: DreamingConfigPort,
): Promise<DreamingProgress> => {
  const row = await config.getConfigRow(db, DREAMING_PROGRESS_KEY);
  return parseDreamingProgress(row?.value_json ?? null);
};

export const readDreamingBatch = async (db: SqliteExecutor, config: DreamingConfigPort) => {
  const { moments, tasks } = await progressFor(db, config);
  const entries = await db.all<{
    id: string;
    at: number;
    happened_at: number;
    content: string;
    thread_title: string | null;
  }>(
    `SELECT e.id, e.created_at AS at, e.happened_at, e.content,
            t.title AS thread_title
       FROM moments e
       LEFT JOIN threads t ON t.id = e.thread_id AND t.deleted_at IS NULL
      WHERE e.deleted_at IS NULL AND e.created_at >= ?
        AND (e.created_at > ? OR e.id NOT IN (SELECT value FROM json_each(?)))
      ORDER BY e.created_at, e.id LIMIT 200`,
    moments.at,
    moments.at,
    JSON.stringify(moments.ids),
  );
  const momentIds = entries.map((e) => e.id);
  const tagsByMoment = new Map<string, string[]>();
  const attachmentsByMoment = new Map<string, string[]>();
  if (momentIds.length > 0) {
    const momentIdsJson = JSON.stringify(momentIds);
    const tagRows = await db.all<{ moment_id: string; name: string }>(
      `SELECT et.moment_id, tg.name
         FROM moment_tags et
         JOIN tags tg ON tg.id = et.tag_id
        WHERE et.moment_id IN (SELECT value FROM json_each(?))`,
      momentIdsJson,
    );
    for (const row of tagRows) {
      const list = tagsByMoment.get(row.moment_id) ?? [];
      list.push(row.name);
      tagsByMoment.set(row.moment_id, list);
    }
    const attachRows = await db.all<{
      moment_id: string;
      kind: string;
      filename: string | null;
      title: string | null;
      domain: string | null;
      duration_ms: number | null;
    }>(
      `SELECT moment_id, kind, filename, title, domain, duration_ms
         FROM moment_attachments
        WHERE moment_id IN (SELECT value FROM json_each(?))`,
      momentIdsJson,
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
      const list = attachmentsByMoment.get(row.moment_id) ?? [];
      list.push(label);
      attachmentsByMoment.set(row.moment_id, list);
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
    newMoments: entries.map(({ at, happened_at, ...entry }) => ({
      ...entry,
      created_at: toIso(at)!,
      happened_at: toIso(happened_at)!,
      tags: tagsByMoment.get(entry.id) ?? [],
      attachment_summaries: attachmentsByMoment.get(entry.id) ?? [],
    })),
    taskConclusions: runs.map((row) => ({
      taskId: row.task_id,
      runId: row.id,
      title: row.title,
      text: truncate(row.summary, 400),
    })),
    progress: {
      moments: coveredDreamingCursor(moments, entries),
      tasks: coveredDreamingCursor(tasks, runs),
    },
  };
};

// Overlapping manual and scheduled runs may finish in either order.
export const confirmDreamingBatch = (
  db: SqliteDatabase,
  batch: DreamingProgress,
  now: number,
  config: DreamingConfigPort,
) =>
  db.transaction(async (tx) => {
    const current = await progressFor(tx, config);
    const next = mergeDreamingProgress(current, batch);
    await config.setConfig(tx, DREAMING_PROGRESS_KEY, JSON.stringify(next), false, now);
  });
