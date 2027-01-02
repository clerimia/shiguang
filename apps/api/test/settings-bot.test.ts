import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import { readJsonConfig, saveJsonConfig } from "../src/services/config-store";

const bindings = env as unknown as Env;

beforeEach(async () => {
  await reset();
});

describe("初见与设置持久化", () => {
  it("所有预设头像均可保存，重进初见不改名或覆盖头像", async () => {
    const hub = getHub(bindings);
    const complete = {
      action: "complete",
      user_display_name: "主人",
      bot_name: "微光",
      avatar: { kind: "preset", id: "0" },
      profile: { mode: "preserve" },
    } as const;
    expect(await hub.completeOnboarding(complete)).toMatchObject({
      onboarding_status: "completed",
      bot: { avatar_url: "avatar://preset/0" },
    });
    for (let id = 0; id <= 11; id++) {
      const avatar_url = `avatar://preset/${id}`;
      expect(await hub.saveBot({ avatar_url })).toMatchObject({ avatar_url });
    }
    expect(await hub.completeOnboarding({ ...complete, bot_name: "重进" })).toMatchObject({
      onboarding_status: "completed",
      bot: { name: "微光", avatar_url: "avatar://preset/11" },
    });
  });

  it("拒绝无效上传和越界预设，失败后保留原 Bot", async () => {
    const hub = getHub(bindings);
    const before = await hub.saveBot({ name: "微光", avatar_url: "avatar://preset/1" });
    const origin = "https://local.example";
    const cookie = SESSION_COOKIE + "=" + (await issueSessionToken(bindings.SESSION_SECRET!, 1));
    const body = new FormData();
    body.set("file", new File(["invalid"], "avatar.png", { type: "image/png" }));
    const upload = await app.request(
      origin + "/api/settings/avatar",
      {
        method: "POST",
        headers: { origin, cookie },
        body,
      },
      bindings,
    );
    expect(upload.status).toBe(400);
    const save = await app.request(
      origin + "/api/settings/general",
      {
        method: "PUT",
        headers: { origin, cookie, "content-type": "application/json" },
        body: JSON.stringify({ bot_name: "改名", avatar_url: "avatar://preset/12" }),
      },
      bindings,
    );
    expect(save.status).toBe(400);
    expect(await hub.readBot()).toEqual(before);
  });

  it("配置首次写入和后续更新均拒绝过期版本，保留密文标志与最新值", async () => {
    const hub = getHub(bindings);
    await hub.bootstrap();
    await runInDurableObject(hub, async (_, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const key = "test_config";
      expect(await readJsonConfig(db, key)).toEqual({ raw: null, stored: {} });
      await saveJsonConfig(db, key, null, { version: 1 }, false, 1);
      const { raw } = await readJsonConfig(db, key);
      await db.transaction((tx) => saveJsonConfig(tx, key, raw, { version: 2 }, true, 2));
      for (const stale of [null, raw]) {
        await expect(saveJsonConfig(db, key, stale, {}, false, 3)).rejects.toMatchObject({
          status: 409,
          code: "VERSION_CONFLICT",
          message: "配置已更新，请刷新后重试",
        });
      }
      expect(await readJsonConfig(db, key)).toMatchObject({ stored: { version: 2 } });
      expect(
        await db.get("SELECT encrypted, updated_at FROM app_config WHERE key = ?", key),
      ).toEqual({ encrypted: 1, updated_at: 2 });
    });
  });
});
