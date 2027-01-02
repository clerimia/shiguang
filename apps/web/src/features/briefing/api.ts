import type {
  BriefingListResponse,
  BriefingPeriod,
  CompanionDiary,
  DailyBriefing,
  DiaryListResponse,
  DiaryUpdateRequest,
} from "@shiguang/shared";
import { request } from "@/lib/api";
export const briefingApi = {
  /* Briefings & Diaries */
  briefings: () => request<BriefingListResponse>("/api/briefings"),
  updateBriefingPreference: (preference: string, period: BriefingPeriod = "morning") =>
    request<{ preference: string; period: BriefingPeriod }>("/api/briefings/preference", {
      method: "PUT",
      body: { preference, period },
    }),
  generateBriefing: (date?: string, period: BriefingPeriod = "morning") =>
    request<{ briefing: DailyBriefing }>("/api/briefings/generate", {
      method: "POST",
      body: { ...(date ? { date } : {}), period },
    }),

  diaries: () => request<DiaryListResponse>("/api/diaries"),
  diary: (date: string) => request<CompanionDiary>(`/api/diaries/${encodeURIComponent(date)}`),
  generateDiary: (date?: string) =>
    request<{ diary: CompanionDiary }>("/api/diaries/generate", {
      method: "POST",
      body: date ? { date } : {},
    }),
  updateDiary: (date: string, input: DiaryUpdateRequest) =>
    request<CompanionDiary>(`/api/diaries/${encodeURIComponent(date)}`, {
      method: "PUT",
      body: input,
    }),
};
