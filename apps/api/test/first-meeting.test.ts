import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it as rawIt, vi } from "vitest";
import { FirstMeetingService, type WelcomeGenerationInput } from "../src/durable/first-meeting";
import {
  getMemoryRow,
  getMemoryFile,
  saveMemoryFileByUser,
  PROFILE_PATH,
  SOUL_PATH,
} from "../src/durable/repos/memory";
import { appendOutboxMessageIdempotent } from "../src/durable/repos/outbox";
import {
  getSetting,
  setSetting,
  getOwnerProfile,
  getBotProfile,
  updateOwnerPreferences,
  updateBotProfile,
} from "../src/durable/repos/settings";
import type { Env } from "../src/env";

const { USER_HUB } = env as unknown as Env;
let activeDb: DurableObjectSqliteDatabase;

beforeEach(async () => {
  await reset();
});

const runInHub = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const stub = USER_HUB.get(USER_HUB.newUniqueId());
  return runInDurableObject(stub, async (instance, state) => {
    await instance.bootstrap();
    activeDb = new DurableObjectSqliteDatabase(state.storage);
    return fn();
  });
};

const it = ((name: string, fn: (...args: unknown[]) => unknown, timeout?: number) =>
  rawIt(
    name,
    async (...args: unknown[]) => {
      await runInHub(() => fn(...args));
    },
    timeout,
  )) as unknown as typeof rawIt;
it.each = ((cases: readonly unknown[]) => {
  const each = rawIt.each(cases as never);
  return ((name: string, fn: (...args: unknown[]) => unknown, timeout?: number) =>
    each(
      name,
      async (...args: unknown[]) => {
        await runInHub(() => fn(...args));
      },
      timeout,
    )) as unknown as ReturnType<typeof rawIt.each>;
}) as unknown as typeof rawIt.each;

const NOW = Date.parse("2026-12-27T17:00:00.000Z");

const input = (
  content_md = `# 我对你的了解\n\n## 自我介绍\n\n喜欢把事情做成。\n\n## 明确兴趣\n\n- 摄影\n- 阅读\n\n## Bot 观察\n`,
) => ({
  action: "complete" as const,
  user_display_name: "  林默  ",
  bot_name: "  微光  ",
  avatar: { kind: "preset" as const, id: "sunrise" },
  profile: { mode: "initialize" as const, expected_version: 7, content_md },
});

const fixture = async (modelAvailable = true) => {
  const db = activeDb;
  await db.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, started_at INTEGER)");
  await db.run(
    "UPDATE bot_profile SET name = '', avatar_url = NULL, owner_display_name = '', updated_at = ? WHERE id = 1",
    NOW,
  );
  await db.run(
    "UPDATE memory_files SET version = 7, updated_at = ? WHERE path = 'PROFILE.md' AND is_core = 1",
    NOW,
  );
  const generateWelcome = vi.fn(
    async (_request: WelcomeGenerationInput) => "你好，林默。我们开始吧。",
  );
  const service = new FirstMeetingService({
    db,
    store: {
      getSetting,
      setSetting,
      getOwnerProfile,
      getBotProfile,
      updateOwnerPreferences,
      updateBotProfile,
      readProfile: (tx) => getMemoryRow(tx, PROFILE_PATH),
      readSoul: (tx) => getMemoryRow(tx, SOUL_PATH),
      latestProfile: (tx) => getMemoryFile(tx, PROFILE_PATH),
      saveProfile: (tx, input, now) =>
        saveMemoryFileByUser(tx, { ...input, path: PROFILE_PATH }, now),
      appendOutboxMessageIdempotent,
    },
    now: () => NOW,
    hasStartedSession: async (tx) =>
      Boolean(await tx.get("SELECT 1 FROM sessions WHERE started_at IS NOT NULL")),
    resolveAvatar: async (avatar) => `avatar://${avatar.kind}/${avatar.id}`,
    model: {
      isAvailable: async () => modelAvailable,
      generateWelcome,
    },
  });
  return { db, service, generateWelcome };
};

describe("FirstMeetingService", () => {
  it("reads pending state and rejects every legacy or extra field", async () => {
    const { service } = await fixture();
    await expect(service.readState()).resolves.toMatchObject({
      onboarding_status: "pending",
      needs_onboarding: true,
      owner: { display_name: "我" },
      bot: { name: "", avatar_url: null },
    });
    await expect(
      service.complete({ ...input(), focus_areas: ["旧字段"] } as never),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
    await expect(
      service.complete({ action: "skip", bot_name: "旧字段" } as never),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
  });

  it("skips exactly once and leaves the profile and avatar untouched", async () => {
    const { service, db, generateWelcome } = await fixture();
    const first = await service.complete({ action: "skip" });
    const second = await service.complete({ action: "skip" });
    expect(first).toMatchObject({
      onboarding_status: "skipped",
      needs_onboarding: false,
      welcome_decision: "suppressed",
    });
    expect(second).toEqual(first);
    expect(generateWelcome).not.toHaveBeenCalled();
    expect(
      await db.get<{ name: string; avatar_url: string | null }>(
        "SELECT name, avatar_url FROM bot_profile WHERE id = 1",
      ),
    ).toEqual({ name: "", avatar_url: null });
  });

  it("commits a first completion, claims one real tool-free welcome, and never reclaims it", async () => {
    const { service, db, generateWelcome } = await fixture();
    const result = await service.complete(input());
    expect(result).toMatchObject({
      onboarding_status: "completed",
      needs_onboarding: false,
      welcome_decision: "claimed",
      owner: { display_name: "林默" },
      bot: { name: "微光", avatar_url: "avatar://preset/sunrise" },
    });
    expect(generateWelcome).toHaveBeenCalledTimes(1);
    expect(generateWelcome.mock.calls[0]?.[0]).toMatchObject({
      owner_display_name: "林默",
      bot_name: "微光",
      profile_version: 8,
      tools: [],
    });
    expect(
      await db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM outbox WHERE run_answer_id = 'onboarding:welcome'",
      ),
    ).toEqual({ count: 1 });
    await service.complete({ ...input(), bot_name: "另一个名字" });
    expect(generateWelcome).toHaveBeenCalledTimes(1);
    expect(await db.get<{ name: string }>("SELECT name FROM bot_profile WHERE id = 1")).toEqual({
      name: "微光",
    });
  });

  it("rolls back the whole completion on a profile version conflict and returns the latest file", async () => {
    const { service, db } = await fixture();
    await db.run(
      "UPDATE memory_files SET version = 8, content_md = ?, updated_by = 'user' WHERE path = 'PROFILE.md'",
      "# 我对你的了解\n\n## 自我介绍\n主人自己的修改\n\n## 明确兴趣\n\n## Bot 观察\n",
    );
    await expect(service.complete(input())).rejects.toMatchObject({
      status: 409,
      code: "VERSION_CONFLICT",
      latest_profile: { version: 8 },
    });
    expect(
      await db.get<{ value_json: string }>(
        "SELECT value_json FROM app_config WHERE key = 'onboarding_status'",
      ),
    ).toEqual({ value_json: '"pending"' });
    expect(
      await db.get<{ name: string; avatar_url: string | null }>(
        "SELECT name, avatar_url FROM bot_profile WHERE id = 1",
      ),
    ).toEqual({ name: "", avatar_url: null });
  });

  it("does not generate after the post-commit session recheck observes a started chat", async () => {
    const { service, db, generateWelcome } = await fixture();
    await db.run("INSERT INTO sessions VALUES ('chat:web', ?)", NOW);
    await service.complete(input());
    expect(generateWelcome).not.toHaveBeenCalled();
    expect(await db.get<{ count: number }>("SELECT COUNT(*) AS count FROM outbox")).toEqual({
      count: 0,
    });
  });

  it("suppresses welcome when the model is unavailable, while still completing", async () => {
    const { service, generateWelcome } = await fixture(false);
    const result = await service.complete(input());
    expect(result.welcome_decision).toBe("suppressed");
    expect(generateWelcome).not.toHaveBeenCalled();
  });
});
