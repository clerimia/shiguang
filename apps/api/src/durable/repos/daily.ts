import type {
  BriefingPeriod,
  BriefingSection,
  CompanionDiary,
  DailyBriefing,
  DiaryUpdateRequest,
} from "@shiguang/shared";
import { toIso } from "@shiguang/shared";
import type { SqliteExecutor } from "../sqlite";

interface BriefingRow {
  date: string;
  period: BriefingPeriod;
  title: string;
  summary: string;
  sections_json: string;
  highlights_json: string;
  pending_reminders_json: string;
  created_at: number;
  updated_at: number;
}

interface DiaryRow {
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
  period: row.period === "evening" ? "evening" : "morning",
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
  period?: BriefingPeriod;
  title: string;
  summary: string;
  sections: BriefingSection[];
  highlights: string[];
  pending_reminders: Array<{ title: string; suggested_prompt: string }>;
}

export const listBriefings = async (db: SqliteExecutor, limit = 28): Promise<DailyBriefing[]> => {
  const rows = await db.all<BriefingRow>(
    `SELECT * FROM daily_briefings
      ORDER BY date DESC, CASE period WHEN 'evening' THEN 0 ELSE 1 END
      LIMIT ?`,
    limit,
  );
  return rows.map(mapBriefing);
};

export const getBriefing = async (
  db: SqliteExecutor,
  date: string,
  period: BriefingPeriod = "morning",
): Promise<DailyBriefing | null> => {
  const row = await db.get<BriefingRow>(
    `SELECT * FROM daily_briefings WHERE date = ? AND period = ?`,
    date,
    period,
  );
  return row ? mapBriefing(row) : null;
};

const briefingContent = (briefing: UpsertBriefingInput): string =>
  JSON.stringify([
    briefing.title,
    briefing.summary,
    briefing.sections,
    briefing.highlights,
    briefing.pending_reminders,
  ]);

export const isNewBriefingContent = (
  previous: DailyBriefing | null,
  next: UpsertBriefingInput,
): boolean => !previous || briefingContent(previous) !== briefingContent(next);

export const claimBriefingNotification = async (
  db: SqliteExecutor,
  date: string,
  period: BriefingPeriod,
  now: number,
): Promise<boolean> =>
  (await db.runCounted(
    `INSERT OR IGNORE INTO briefing_notification_claims (dedupe_key, notified_at) VALUES (?, ?)`,
    `briefing:${date}:${period}`,
    now,
  )) === 1;

export const upsertBriefing = async (
  db: SqliteExecutor,
  input: UpsertBriefingInput,
  now: number,
): Promise<DailyBriefing> => {
  const period: BriefingPeriod = input.period ?? "morning";
  await db.run(
    `INSERT INTO daily_briefings
      (date, period, title, summary, sections_json, highlights_json, pending_reminders_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(date, period) DO UPDATE SET
       title = excluded.title,
       summary = excluded.summary,
       sections_json = excluded.sections_json,
       highlights_json = excluded.highlights_json,
       pending_reminders_json = excluded.pending_reminders_json,
       updated_at = excluded.updated_at`,
    input.date,
    period,
    input.title,
    input.summary,
    JSON.stringify(input.sections),
    JSON.stringify(input.highlights),
    JSON.stringify(input.pending_reminders),
    now,
    now,
  );
  return (await getBriefing(db, input.date, period))!;
};

export const listDiaries = async (db: SqliteExecutor, limit = 30): Promise<CompanionDiary[]> => {
  const rows = await db.all<DiaryRow>(
    `SELECT * FROM companion_diaries ORDER BY date DESC LIMIT ?`,
    limit,
  );
  return rows.map(mapDiary);
};

export const getDiary = async (
  db: SqliteExecutor,
  date: string,
): Promise<CompanionDiary | null> => {
  const row = await db.get<DiaryRow>(`SELECT * FROM companion_diaries WHERE date = ?`, date);
  return row ? mapDiary(row) : null;
};

export const upsertDiary = async (
  db: SqliteExecutor,
  input: { date: string; title: string; content_md: string },
  now: number,
): Promise<CompanionDiary> => {
  await db.run(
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
  return (await getDiary(db, input.date))!;
};

export const updateDiary = async (
  db: SqliteExecutor,
  date: string,
  patch: DiaryUpdateRequest,
  now: number,
): Promise<CompanionDiary | null> => {
  const existing = await getDiary(db, date);
  if (!existing) return null;
  await db.run(
    `UPDATE companion_diaries SET title = ?, content_md = ?, updated_at = ? WHERE date = ?`,
    patch.title ?? existing.title,
    patch.content_md,
    now,
    date,
  );
  return getDiary(db, date);
};
