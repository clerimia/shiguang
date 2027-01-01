import { describe, expect, it } from "vitest";
import pkg from "../package.json";
import * as root from "./index";
import * as moments from "./moments";
import * as artifacts from "./artifacts";
import * as chat from "./chat";
import * as tasks from "./tasks";
import * as memory from "./memory";
import * as daily from "./daily";
import * as settings from "./settings";
import * as bot from "./bot";
import * as machine from "./machine";
import * as notifications from "./notifications";
import * as profile from "./profile";

const now = "2026-11-10T08:00:00.000Z";

const publicSubpaths = {
  "./moments": moments,
  "./artifacts": artifacts,
  "./chat": chat,
  "./tasks": tasks,
  "./memory": memory,
  "./daily": daily,
  "./settings": settings,
  "./bot": bot,
  "./machine": machine,
  "./notifications": notifications,
  "./profile": profile,
} as const;

describe("@shiguang/shared public domain subpaths", () => {
  it("declares exactly the approved public exports and keeps internal helpers private", () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([".", ...Object.keys(publicSubpaths)].sort());
    expect(pkg.exports).not.toHaveProperty("./primitives");
    expect(pkg.exports).not.toHaveProperty("./settings-machine");
    expect(pkg.exports).not.toHaveProperty("./runtime");
    expect(pkg.exports).not.toHaveProperty("./contracts");
  });

  it.each(Object.entries(publicSubpaths))(
    "exports exact root references from %s",
    (_subpath, mod) => {
      const keys = Object.keys(mod);
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(root).toHaveProperty(key);
        expect(mod[key as keyof typeof mod]).toBe(root[key as keyof typeof root]);
      }
    },
  );

  it("validates representative payloads and error semantics across every domain subpath", () => {
    // moments
    expect(moments.createMomentSchema.safeParse({ content: "灵感" }).success).toBe(true);
    const badMoment = moments.createMomentSchema.safeParse({});
    expect(badMoment.success).toBe(false);
    expect(badMoment.error?.issues[0]?.message).toBe("content or attachments is required");

    // artifacts
    expect(
      artifacts.publishArtifactInputSchema.safeParse({
        title: "周报",
        type: "document",
        content_text: "# ok",
      }).success,
    ).toBe(true);
    const badArtifact = artifacts.artifactListQuerySchema.safeParse({
      type: "web",
      category: "web",
    });
    expect(badArtifact.success).toBe(false);
    expect(badArtifact.error?.issues[0]?.message).toBe("type and category are mutually exclusive");
    expect(artifacts.artifactCategory("file", "image/png")).toBe("image");

    // chat
    expect(chat.chatSendSchema.safeParse({ text: "你好" }).success).toBe(true);
    const badChat = chat.chatSendSchema.safeParse({});
    expect(badChat.success).toBe(false);
    expect(badChat.error?.issues[0]?.message).toBe(
      "text, handoff_moment_ids, handoff_thread_ids, or artifact_refs is required",
    );
    expect(chat.messagePartSchema.parse({ type: "unknown_part", foo: 1 })).toEqual({
      type: "text",
      text: '{"foo":1}',
    });

    // tasks
    expect(
      tasks.createTaskSchema.safeParse({
        kind: "one_off",
        title: "查资料",
        prompt: "总结",
      }).success,
    ).toBe(true);
    const badRoutine = tasks.createTaskSchema.safeParse({
      kind: "routine",
      title: "日报",
      prompt: "总结",
    });
    expect(badRoutine.success).toBe(false);
    expect(badRoutine.error?.issues[0]?.message).toBe(
      "routine tasks require at least one cron expression or fire_at",
    );

    // memory
    expect(memory.memoryFolderNameSchema.safeParse("notes").success).toBe(true);
    const badFolder = memory.memoryFolderNameSchema.safeParse("MEMORY.md");
    expect(badFolder.success).toBe(false);
    expect(badFolder.error?.issues[0]?.message).toBe("文件夹名称不可用");
    expect(memory.MEMORY_IMPORT_LIMIT).toBe(10 * 1024 * 1024);

    // daily
    expect(daily.dateKeySchema.safeParse("2026-11-10").success).toBe(true);
    const badDate = daily.dateKeySchema.safeParse("2026/11/10");
    expect(badDate.success).toBe(false);
    expect(badDate.error?.issues[0]?.message).toBe("expected YYYY-MM-DD");
    expect(daily.briefingPeriodSchema.options).toEqual(["morning", "evening"]);

    // settings
    expect(
      settings.modelConfigUpdateSchema.safeParse({ base_url: "https://api.example" }).success,
    ).toBe(true);
    const badBaseUrl = settings.modelConfigUpdateSchema.safeParse({
      base_url: "http://insecure.example",
    });
    expect(badBaseUrl.success).toBe(false);
    expect(badBaseUrl.error?.issues[0]?.message).toBe("请输入 HTTPS 服务地址");
    expect(
      settings.machineViewSchema.safeParse({ kind: "desktop", mode: "observe", space: "2" })
        .success,
    ).toBe(false);

    // bot
    expect(bot.timeOfDaySchema.safeParse("07:30").success).toBe(true);
    const badBootstrap = bot.bootstrapSchema.safeParse({
      owner: { display_name: "小明", font_scale: "normal", updated_at: now },
      bot: {
        name: "拾光",
        avatar_url: null,
        briefing_time: "07:30",
        created_at: now,
        updated_at: now,
      },
      needs_onboarding: false,
      onboarding_status: "pending",
      server_time: now,
    });
    expect(badBootstrap.success).toBe(false);
    expect(badBootstrap.error?.issues[0]?.message).toBe(
      "needs_onboarding must match onboarding_status",
    );

    // machine
    expect(machine.machineReleaseIsNewer("v0.2.0", "v0.1.0")).toBe(true);
    expect(machine.machineCapabilityMethodSchema.safeParse("exec").success).toBe(true);
    expect(machine.machineCapabilityMethodSchema.safeParse("transfer.put").success).toBe(false);

    // notifications
    expect(notifications.defaultNotificationPreferences.enabled).toBe(false);
    expect(
      notifications.pushSubscribeSchema.safeParse({ endpoint: "http://insecure.example" }).success,
    ).toBe(false);
    expect(
      notifications.notificationForBriefing(
        { date: "2026-11-10", period: "evening", notify: true },
        { ...notifications.defaultNotificationPreferences, enabled: true },
      )?.body,
    ).toBe("晚间简报已送达");

    // profile
    const built = profile.buildProfileMarkdown({ introduction: "你好", interests: ["阅读"] });
    expect(profile.parseProfileMarkdown(built)).toEqual({
      introduction: "你好",
      interests: ["阅读"],
      observations: "",
    });
    expect(() => profile.buildProfileMarkdown({ introduction: "ok", interests: ["a\nb"] })).toThrow(
      "每项明确兴趣应为 1–40 字的单行文本",
    );
  });
});
