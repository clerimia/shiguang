import { defaultNotificationPreferences, type DailyBriefing } from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import type { SqliteDatabase, SqliteExecutor } from "../../durable/sqlite";
import {
  DREAMING_PROGRESS_KEY,
  NOTIFICATION_PREFS_KEY,
  briefingContentFingerprint,
  briefingPreferenceKey,
  briefingReminderMarkerKey,
  coveredDreamingCursor,
  mergeDreamingCursor,
  mergeDreamingProgress,
  parseDreamingProgress,
  parseNotificationPreferences,
  publishBriefing,
  type BriefingContent,
} from "./index";

const makeContent = (summary: string): BriefingContent => ({
  title: "早间简报",
  summary,
  sections: [{ tag: "重点", title: summary, items: [{ title: "推进一项" }] }],
  highlights: [summary],
  pending_reminders: [{ title: "回顾", suggested_prompt: "帮我回顾今天" }],
});

const makeBriefing = (date: string, period: "morning" | "evening", content: BriefingContent) =>
  ({
    date,
    period,
    ...content,
    created_at: "2026-12-27T00:00:00.000Z",
    updated_at: "2026-12-27T00:00:00.000Z",
  }) satisfies DailyBriefing;

const makeFakeDb = () => {
  const tx = {} as SqliteExecutor;
  const transaction = vi.fn(async <T>(fn: (executor: SqliteExecutor) => Promise<T>) => fn(tx));
  return { db: { transaction } as unknown as SqliteDatabase, tx, transaction };
};

describe("daily domain rules", () => {
  it("computes deterministic briefing fingerprints and keys", () => {
    const a = makeContent("内容 A");
    const b = makeContent("内容 B");
    expect(briefingContentFingerprint(a)).toBe(briefingContentFingerprint(makeContent("内容 A")));
    expect(briefingContentFingerprint(a)).not.toBe(briefingContentFingerprint(b));
    expect(briefingReminderMarkerKey("2026-12-27", "morning")).toBe("briefing:2026-12-27:morning");
    expect(briefingPreferenceKey("morning")).toBe("briefing_preference");
    expect(briefingPreferenceKey("evening")).toBe("evening_briefing_preference");
    expect(NOTIFICATION_PREFS_KEY).toBe("notification_prefs");
    expect(DREAMING_PROGRESS_KEY).toBe("dreaming_progress");
  });

  it("falls back to default notification preferences on missing or invalid JSON", () => {
    expect(parseNotificationPreferences(null)).toEqual(defaultNotificationPreferences);
    expect(parseNotificationPreferences("{not-json")).toEqual(defaultNotificationPreferences);
    expect(parseNotificationPreferences(JSON.stringify({ enabled: "yes" }))).toEqual(
      defaultNotificationPreferences,
    );
    const valid = {
      enabled: true,
      categories: { approval: false, briefing: true, proactive: true },
    };
    expect(parseNotificationPreferences(JSON.stringify(valid))).toEqual(valid);
  });

  it("merges and advances dreaming cursors without losing same-millisecond ties", () => {
    expect(parseDreamingProgress(null)).toEqual({
      moments: { at: 0, ids: [] },
      tasks: { at: 0, ids: [] },
    });
    expect(mergeDreamingCursor({ at: 10, ids: ["a", "b"] }, { at: 10, ids: ["b", "c"] })).toEqual({
      at: 10,
      ids: ["a", "b", "c"],
    });
    expect(mergeDreamingCursor({ at: 20, ids: ["z"] }, { at: 10, ids: ["a"] })).toEqual({
      at: 20,
      ids: ["z"],
    });
    expect(
      coveredDreamingCursor({ at: 10, ids: ["a"] }, [
        { id: "b", at: 10 },
        { id: "c", at: 11 },
        { id: "d", at: 11 },
      ]),
    ).toEqual({ at: 11, ids: ["c", "d"] });
    expect(coveredDreamingCursor({ at: 10, ids: ["a"] }, [])).toEqual({ at: 10, ids: ["a"] });
    expect(
      mergeDreamingProgress(
        { moments: { at: 10, ids: ["m1"] }, tasks: { at: 5, ids: ["t1"] } },
        { moments: { at: 10, ids: ["m2"] }, tasks: { at: 9, ids: ["t2"] } },
      ),
    ).toEqual({
      moments: { at: 10, ids: ["m1", "m2"] },
      tasks: { at: 9, ids: ["t2"] },
    });
  });

  it("throws SyntaxError for corrupt empty-string dreaming progress while defaulting null", () => {
    expect(parseDreamingProgress(null)).toEqual({
      moments: { at: 0, ids: [] },
      tasks: { at: 0, ids: [] },
    });
    expect(() => parseDreamingProgress("")).toThrow(SyntaxError);
  });
});

describe("publishBriefing orchestration ports", () => {
  it("claims marker and notifies only on scheduled changed publications", async () => {
    const { db, tx } = makeFakeDb();
    const content = makeContent("今日重点");
    const upsertBriefing = vi.fn(async () => ({
      briefing: makeBriefing("2026-12-27", "morning", content),
      changed: true,
    }));
    const claimReminderMarker = vi.fn(async () => true);
    const emitWss = vi.fn();
    const sendNotify = vi.fn();

    const result = await publishBriefing({
      db,
      date: "2026-12-27",
      period: "morning",
      content,
      source: "scheduled",
      now: 1000,
      upsertBriefing,
      claimReminderMarker,
      emitWss,
      sendNotify,
    });

    expect(result).toMatchObject({ changed: true, notify: true });
    expect(upsertBriefing).toHaveBeenCalledWith(
      tx,
      { date: "2026-12-27", period: "morning", ...content },
      1000,
    );
    expect(claimReminderMarker).toHaveBeenCalledWith(tx, "briefing:2026-12-27:morning", 1000);
    expect(emitWss).toHaveBeenCalledWith({
      type: "briefing.updated",
      date: "2026-12-27",
      period: "morning",
      notify: true,
    });
    expect(sendNotify).toHaveBeenCalledWith({
      type: "briefing.updated",
      date: "2026-12-27",
      period: "morning",
      notify: true,
    });
  });

  it("skips marker claim and delivery on unchanged content or manual refresh", async () => {
    const { db } = makeFakeDb();
    const content = makeContent("未变更");
    const emitWss = vi.fn();
    const sendNotify = vi.fn();
    const claimReminderMarker = vi.fn(async () => true);

    const unchanged = await publishBriefing({
      db,
      date: "2026-12-27",
      period: "morning",
      content,
      source: "scheduled",
      now: 2000,
      upsertBriefing: async () => ({
        briefing: makeBriefing("2026-12-27", "morning", content),
        changed: false,
      }),
      claimReminderMarker,
      emitWss,
      sendNotify,
    });
    expect(unchanged).toMatchObject({ changed: false, notify: false });
    expect(claimReminderMarker).not.toHaveBeenCalled();
    expect(emitWss).not.toHaveBeenCalled();
    expect(sendNotify).not.toHaveBeenCalled();

    const manual = await publishBriefing({
      db,
      date: "2026-12-27",
      period: "evening",
      content,
      source: "manual",
      now: 3000,
      upsertBriefing: async () => ({
        briefing: makeBriefing("2026-12-27", "evening", content),
        changed: true,
      }),
      claimReminderMarker,
      emitWss,
      sendNotify,
    });
    expect(manual).toMatchObject({ changed: true, notify: false });
    expect(claimReminderMarker).not.toHaveBeenCalled();
    expect(emitWss).toHaveBeenCalledTimes(1);
    expect(sendNotify).not.toHaveBeenCalled();
  });

  it("suppresses notify when marker was already claimed and ignores delivery errors", async () => {
    const { db } = makeFakeDb();
    const content = makeContent("修订版");
    const sendNotify = vi.fn();

    const duplicateMarker = await publishBriefing({
      db,
      date: "2026-12-27",
      period: "morning",
      content,
      source: "scheduled",
      now: 4000,
      upsertBriefing: async () => ({
        briefing: makeBriefing("2026-12-27", "morning", content),
        changed: true,
      }),
      claimReminderMarker: async () => false,
      emitWss: async () => {
        throw new Error("wss down");
      },
      sendNotify,
    });

    expect(duplicateMarker).toMatchObject({ changed: true, notify: false });
    expect(sendNotify).not.toHaveBeenCalled();

    const notifyError = await publishBriefing({
      db,
      date: "2026-12-27",
      period: "evening",
      content,
      source: "scheduled",
      now: 5000,
      upsertBriefing: async () => ({
        briefing: makeBriefing("2026-12-27", "evening", content),
        changed: true,
      }),
      claimReminderMarker: async () => true,
      emitWss: async () => {
        throw new Error("wss down");
      },
      sendNotify: async () => {
        throw new Error("push down");
      },
    });
    expect(notifyError).toMatchObject({ changed: true, notify: true });
  });
});
