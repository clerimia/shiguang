import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { notificationForBriefing } from "@shiguang/shared";
import type { BriefingContent } from "../src/durable/repos/daily";
import {
  claimBriefingReminderMarker,
  getBriefing,
  upsertBriefingIfChanged,
} from "../src/durable/repos/daily";
import { getNotificationPreferences } from "../src/durable/repos/push";
import { getSetting } from "../src/durable/repos/settings";
import { publishBriefing } from "../src/domains/daily";
import { sendBriefingPush } from "../src/services/push";
import type { Env } from "../src/env";

const content = (summary: string): BriefingContent => ({
  title: "早间简报",
  summary,
  sections: [
    {
      tag: "今日重点",
      title: summary,
      items: [{ title: "先完成一件最重要的事" }],
    },
  ],
  highlights: [summary],
  pending_reminders: [{ title: "开始", suggested_prompt: "帮我安排今天的第一步" }],
});

const withDatabase = async (test: (db: DurableObjectSqliteDatabase) => Promise<void>) => {
  const { USER_HUB } = env as unknown as Env;
  await runInDurableObject(USER_HUB.get(USER_HUB.newUniqueId()), async (hub, state) => {
    await hub.bootstrap();
    await test(new DurableObjectSqliteDatabase(state.storage));
  });
};

describe("briefing publication", () => {
  it("publishes once, atomically de-duplicates repeated content, and emits WSS plus notify only once", async () => {
    await withDatabase(async (db) => {
      const emitWss = vi.fn();
      const sendNotify = vi.fn();
      const input = {
        db,
        date: "2026-12-27",
        period: "morning" as const,
        content: content("今天先完成项目收尾"),
        source: "scheduled" as const,
        now: 1000,
        upsertBriefing: upsertBriefingIfChanged,
        claimReminderMarker: claimBriefingReminderMarker,
        emitWss,
        sendNotify,
      };

      const concurrent = await Promise.all([
        publishBriefing(input),
        publishBriefing({ ...input, now: 1001 }),
      ]);
      expect(concurrent.filter((result) => result.notify)).toHaveLength(1);
      expect(concurrent.filter((result) => result.changed)).toHaveLength(1);
      await expect(publishBriefing({ ...input, now: 2000 })).resolves.toMatchObject({
        changed: false,
        notify: false,
      });
      await expect(
        publishBriefing({ ...input, content: content("后续修订内容"), now: 3000 }),
      ).resolves.toMatchObject({ changed: true, notify: false });

      expect(emitWss).toHaveBeenCalledTimes(2);
      expect(emitWss).toHaveBeenCalledWith({
        type: "briefing.updated",
        date: "2026-12-27",
        period: "morning",
        notify: true,
      });
      expect(sendNotify).toHaveBeenCalledTimes(1);
      expect(
        await db.get<{ value_json: string }>(
          `SELECT value_json FROM app_config WHERE key = ?`,
          "briefing:2026-12-27:morning",
        ),
      ).toMatchObject({ value_json: JSON.stringify({ notified: true }) });
      expect(await getBriefing(db, "2026-12-27", "morning")).toMatchObject({
        summary: "后续修订内容",
      });
    });
  });

  it("updates a manual refresh for WSS while keeping notification qualification separate", async () => {
    await withDatabase(async (db) => {
      const emitWss = vi.fn();
      const sendNotify = vi.fn();
      const result = await publishBriefing({
        db,
        date: "2026-12-27",
        period: "evening",
        content: content("手动刷新后的晚间内容"),
        source: "manual",
        now: 1000,
        upsertBriefing: upsertBriefingIfChanged,
        claimReminderMarker: claimBriefingReminderMarker,
        emitWss,
        sendNotify,
      });

      expect(result).toMatchObject({ changed: true, notify: false });
      expect(emitWss).toHaveBeenCalledWith({
        type: "briefing.updated",
        date: "2026-12-27",
        period: "evening",
        notify: false,
      });
      expect(sendNotify).not.toHaveBeenCalled();
    });
  });

  it("keeps briefing notifications behind the shared enabled and category preferences", () => {
    const event = { date: "2026-12-27", period: "morning" as const, notify: true };
    expect(
      notificationForBriefing(event, {
        enabled: false,
        categories: { approval: true, briefing: true, proactive: true },
      }),
    ).toBeNull();
    expect(
      notificationForBriefing(event, {
        enabled: true,
        categories: { approval: true, briefing: false, proactive: true },
      }),
    ).toBeNull();
    expect(
      notificationForBriefing(event, {
        enabled: true,
        categories: { approval: true, briefing: true, proactive: true },
      }),
    ).toMatchObject({
      tag: "shiguang-briefing-2026-12-27-morning",
      url: "/briefing?date=2026-12-27&period=morning",
    });
  });

  it("skips offline push when briefing notifications are disabled", async () => {
    await withDatabase(async (db) => {
      await expect(
        sendBriefingPush({
          db,
          env: env as unknown as Env,
          event: { date: "2026-12-27", period: "morning", notify: true },
          readPreferences: () => getNotificationPreferences(db, getSetting),
        }),
      ).resolves.toEqual({ sent: 0, skipped: true });
    });
  });

  it("does not replace the previous version when the transaction fails", async () => {
    await withDatabase(async (db) => {
      await publishBriefing({
        db,
        date: "2026-12-27",
        period: "morning",
        content: content("旧版本"),
        source: "scheduled",
        now: 1000,
        upsertBriefing: upsertBriefingIfChanged,
        claimReminderMarker: claimBriefingReminderMarker,
      });
      const originalTransaction = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementationOnce(async () => {
        throw new Error("model publication failed");
      });

      await expect(
        publishBriefing({
          db,
          date: "2026-12-27",
          period: "morning",
          content: content("不应覆盖"),
          source: "scheduled",
          now: 2000,
          upsertBriefing: upsertBriefingIfChanged,
          claimReminderMarker: claimBriefingReminderMarker,
        }),
      ).rejects.toThrow("model publication failed");
      expect(await getBriefing(db, "2026-12-27", "morning")).toMatchObject({ summary: "旧版本" });
      vi.restoreAllMocks();
      expect(originalTransaction).toBeDefined();
    });
  });

  it("keeps a committed version when post-commit delivery fails", async () => {
    await withDatabase(async (db) => {
      const result = await publishBriefing({
        db,
        date: "2026-12-27",
        period: "evening",
        content: content("推送失败也要保留的简报"),
        source: "scheduled",
        now: 1000,
        upsertBriefing: upsertBriefingIfChanged,
        claimReminderMarker: claimBriefingReminderMarker,
        emitWss: async () => {
          throw new Error("WSS disconnected");
        },
        sendNotify: async () => {
          throw new Error("offline push unavailable");
        },
      });

      expect(result).toMatchObject({ changed: true, notify: true });
      expect(await getBriefing(db, "2026-12-27", "evening")).toMatchObject({
        summary: "推送失败也要保留的简报",
      });
    });
  });
});
