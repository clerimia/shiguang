import type {
  BriefingSection,
  CompanionDiary,
  DailyBriefing,
  DiaryUpdateRequest,
} from "@shiguang/shared";
import { toIso } from "@shiguang/shared";

interface BriefingRow extends Record<string, SqlStorageValue> {
  date: string;
  title: string;
  summary: string;
  sections_json: string;
  highlights_json: string;
  pending_reminders_json: string;
  created_at: number;
  updated_at: number;
}

interface DiaryRow extends Record<string, SqlStorageValue> {
  date: string;
  title: string;
  content_md: string;
  created_at: number;
  updated_at: number;
}

const parseJson = <T>(raw: string, fallback: T): T => {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const mapBriefing = (row: BriefingRow): DailyBriefing => ({
  date: row.date,
  title: row.title,
  summary: row.summary,
  sections: parseJson<BriefingSection[]>(row.sections_json, []),
  highlights: parseJson<string[]>(row.highlights_json, []),
  pending_reminders: parseJson<Array<{ title: string; suggested_prompt: string }>>(
    row.pending_reminders_json,
    [],
  ),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const mapDiary = (row: DiaryRow): CompanionDiary => ({
  date: row.date,
  title: row.title,
  content_md: row.content_md,
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

export interface UpsertBriefingInput {
  date: string;
  title: string;
  summary: string;
  sections: BriefingSection[];
  highlights: string[];
  pending_reminders: Array<{ title: string; suggested_prompt: string }>;
}

export const listBriefings = (sql: SqlStorage, limit = 14): DailyBriefing[] =>
  sql
    .exec<BriefingRow>(`SELECT * FROM daily_briefings ORDER BY date DESC LIMIT ?`, limit)
    .toArray()
    .map(mapBriefing);

export const getBriefing = (sql: SqlStorage, date: string): DailyBriefing | null => {
  const row = sql
    .exec<BriefingRow>(`SELECT * FROM daily_briefings WHERE date = ?`, date)
    .toArray()[0];
  return row ? mapBriefing(row) : null;
};

export const upsertBriefing = (
  sql: SqlStorage,
  input: UpsertBriefingInput,
  now: number,
): DailyBriefing => {
  sql.exec(
    `INSERT INTO daily_briefings
      (date, title, summary, sections_json, highlights_json, pending_reminders_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET
       title = excluded.title,
       summary = excluded.summary,
       sections_json = excluded.sections_json,
       highlights_json = excluded.highlights_json,
       pending_reminders_json = excluded.pending_reminders_json,
       updated_at = excluded.updated_at`,
    input.date,
    input.title,
    input.summary,
    JSON.stringify(input.sections),
    JSON.stringify(input.highlights),
    JSON.stringify(input.pending_reminders),
    now,
    now,
  );
  return getBriefing(sql, input.date)!;
};

export const listDiaries = (sql: SqlStorage, limit = 30): CompanionDiary[] =>
  sql
    .exec<DiaryRow>(`SELECT * FROM companion_diaries ORDER BY date DESC LIMIT ?`, limit)
    .toArray()
    .map(mapDiary);

export const getDiary = (sql: SqlStorage, date: string): CompanionDiary | null => {
  const row = sql
    .exec<DiaryRow>(`SELECT * FROM companion_diaries WHERE date = ?`, date)
    .toArray()[0];
  return row ? mapDiary(row) : null;
};

export const upsertDiary = (
  sql: SqlStorage,
  input: { date: string; title: string; content_md: string },
  now: number,
): CompanionDiary => {
  sql.exec(
    `INSERT INTO companion_diaries (date, title, content_md, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET
       title = excluded.title,
       content_md = excluded.content_md,
       updated_at = excluded.updated_at`,
    input.date,
    input.title,
    input.content_md,
    now,
    now,
  );
  return getDiary(sql, input.date)!;
};

export const updateDiary = (
  sql: SqlStorage,
  date: string,
  patch: DiaryUpdateRequest,
  now: number,
): CompanionDiary | null => {
  const existing = getDiary(sql, date);
  if (!existing) return null;
  sql.exec(
    `UPDATE companion_diaries SET title = ?, content_md = ?, updated_at = ? WHERE date = ?`,
    patch.title ?? existing.title,
    patch.content_md,
    now,
    date,
  );
  return getDiary(sql, date);
};
