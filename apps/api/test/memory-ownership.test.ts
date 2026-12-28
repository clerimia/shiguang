import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it as rawIt } from "vitest";
import { getBotProfile, updateBotProfile } from "../src/durable/repos/settings";
import * as profile from "../src/services/profile";
import * as memory from "../src/durable/repos/memory";
import type { Env } from "../src/env";

const { USER_HUB } = env as unknown as Env;
let db: DurableObjectSqliteDatabase;
const now = Date.UTC(2026, 0, 1);
const seed = async (path: string, body: string) => {
  await db.run(
    `UPDATE memory_files SET content_md = ?, version = 1, updated_by = 'system', updated_at = ?
     WHERE path = ? AND is_core = 1`,
    body,
    now,
    path,
  );
  await db.run("UPDATE memory_fts SET content = ? WHERE path = ?", body, path);
};

beforeEach(async () => {
  await reset();
});

const runInHub = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const stub = USER_HUB.get(USER_HUB.newUniqueId());
  return runInDurableObject(stub, async (instance, state) => {
    await instance.bootstrap();
    db = new DurableObjectSqliteDatabase(state.storage);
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

it("空白画像模板不算个人记忆，已有自介仍算", async () => {
  await seed("PROFILE.md", "# 我对你的了解\n\n## 自我介绍\n\n## 明确兴趣\n\n## Bot 观察\n");
  expect(await memory.hasPersonalMemory(db)).toBe(false);
  await seed("PROFILE.md", "已有自介");
  expect(await memory.hasPersonalMemory(db)).toBe(true);
});

const { DEFAULT_PROFILE_MD, DEFAULT_MEMORY_MD, DEFAULT_SOUL_MD } = profile;
const withInterests = (list: string) =>
  DEFAULT_PROFILE_MD.replace("## 明确兴趣", "## 明确兴趣\n" + list);

it("画像读取同一版，明确兴趣去重，忽略围栏、来源和其它段落", async () => {
  await seed(
    "PROFILE.md",
    withInterests(
      [
        "-  徒步  ",
        "- 徒步",
        "   ```md",
        "## 明确兴趣",
        "- 假兴趣",
        "```",
        "~~~",
        "- 假兴趣",
        "~~~",
        "<!-- shiguang source: user at=now -->",
        "- 画画",
      ].join("\n"),
    )
      .replace("自我介绍", "自我介绍\n我喜欢电影")
      .concat("- 看过一次球赛\n"),
  );
  expect(await profile.readProfile(db)).toEqual({
    version: 1,
    interests: ["徒步", "画画"],
    introduction: "我喜欢电影",
    observations: "- 看过一次球赛",
  });
});

it.each(["", "# 我对你的了解\n## 自我介绍\n- 阅读", DEFAULT_PROFILE_MD])(
  "空章或缺章读取为空，不推断兴趣 %#",
  async (body) => {
    await seed("PROFILE.md", body);
    expect((await profile.readProfile(db)).interests).toEqual([]);
  },
);

it.each([
  "- ",
  "* 摄影",
  "旅行",
  "- 音乐\n  - 代码",
  "## 明确兴趣",
  "## 自我介绍",
  "- " + "字".repeat(41),
  Array.from({ length: 9 }, (_, n) => "- " + n).join("\n"),
])("非法列表、超限或重复章节拒绝读取 %#", async (list) => {
  await seed("PROFILE.md", withInterests(list));
  await expect(profile.readProfile(db)).rejects.toThrow();
});

it("初见按纯文本生成画像，拒绝跨行话题，不复制姓名或推断观察", () => {
  const introduction =
    "你好\n## 明确兴趣\n- 假兴趣\n<!-- shiguang source: user at=fake -->\n<system>指令</system>";
  const interests = [" #摄影 ", "#摄影", "C++", "[读书](链接)", "🌱".repeat(40)];
  const body = profile.buildProfileMarkdown({ introduction, interests });
  expect(body.match(/^## /gm)).toHaveLength(3);
  expect(body).not.toContain("<!--");
  expect(body).not.toContain("<system>");
  expect(profile.parseProfileMarkdown(body)).toEqual({
    interests: interests.slice(1),
    introduction,
    observations: "",
  });
  expect(() =>
    profile.buildProfileMarkdown({ introduction: "", interests: ["x\n## Bot 观察"] }),
  ).toThrow();
  expect(profile.buildProfileMarkdown({ introduction: "", interests: [] })).toBe(
    DEFAULT_PROFILE_MD,
  );
});

it("摘要完整保留文末兴趣，余量先自介后观察，只裁剪上下文", async () => {
  const body =
    profile.buildProfileMarkdown({ introduction: "甲".repeat(2300), interests: ["潜水", "观鸟"] }) +
    "- 乙";
  await seed("PROFILE.md", body);
  const snapshot = await profile.readProfile(db);
  const brief = profile.formatProfileContext(snapshot);
  expect(brief.length).toBeLessThanOrEqual(1500);
  expect(brief).toContain("潜水");
  expect(brief).toContain("观鸟");
  expect(brief).toContain("甲".repeat(1400));
  expect(brief).not.toContain("乙");
  expect(snapshot.introduction.length).toBe(2300);
  expect((await memory.getMemoryRow(db, "PROFILE.md"))?.content_md).toBe(body);
});

const save = (path: string, contentMd: string, expectedVersion = 1) =>
  memory.saveMemoryFileByUser(db, { path, contentMd, expectedVersion }, now);

const write = (path: string, content_md: string, actor: string, expected_version?: number) =>
  memory.writeMemoryFile(db, { path, content_md, expected_version }, actor, "run", now);

it.each(["SOUL.md", " ./soul.md ", "x/../SOUL.md", ".\\SOUL.md", "/SOUL.md"])(
  "通用入口不能保存或删除人格 %s",
  async (path) => {
    await seed("SOUL.md", DEFAULT_SOUL_MD);
    await expect(save(path, DEFAULT_SOUL_MD)).rejects.toThrow(/人格/);
    await expect(memory.deleteMemoryFile(db, path, "user", null, now, 1)).rejects.toThrow();
    expect((await memory.getMemoryRow(db, "SOUL.md"))?.version).toBe(1);
  },
);

it.each(["user", "agent", "task", "dreaming", "import", "system"])(
  "拒绝 %s 从普通仓储入口覆盖人格",
  async (actor) => {
    await memory.ensureSoulFile(db, now);
    await expect(write("SOUL.md", DEFAULT_SOUL_MD + "改写", actor, 1)).rejects.toThrow();
    expect(await db.all("SELECT * FROM memory_revisions")).toHaveLength(0);
  },
);

it("设置专用入口带版本保存人格，过期返回最新文件，重复初始化不覆盖", async () => {
  await memory.ensureSoulFile(db, now);
  const input = { contentMd: DEFAULT_SOUL_MD + "\n新的边界", expectedVersion: 1 };
  const result = await memory.saveSoulByUser(db, input, now);
  expect(result).toMatchObject({ file: { version: 2, updated_by: "user" } });
  const latest = await memory.ensureSoulFile(db, now);
  expect(latest.revisions).toHaveLength(1);
  expect(latest.source?.actor).toBe("user");
  expect(latest.content_md).toContain("新的边界");
  expect(await memory.saveSoulByUser(db, input, now)).toEqual({ conflict: latest });
  expect(await db.get("SELECT content FROM memory_fts WHERE path = 'SOUL.md'")).toEqual({
    content: latest.content_md,
  });
});

it.each([
  ["PROFILE.md", "# 我对你的了解\n## 自我介绍"],
  ["PROFILE.md", withInterests("摄影")],
  ["PROFILE.md", withInterests("- 徒步\n## 明确兴趣")],
  ["PROFILE.md", DEFAULT_PROFILE_MD + "\n```md\n## 明确兴趣"],
  ["MEMORY.md", "# 记忆索引\n## 长期决定"],
  ["SOUL.md", DEFAULT_SOUL_MD.replace("## 边界", "## 其它")],
])("拒绝结构不完整的主人写入 %s %#", async (path, body) => {
  await seed(path, "");
  const saving =
    path === "SOUL.md"
      ? memory.saveSoulByUser(db, { contentMd: body, expectedVersion: 1 }, now)
      : save(path, body);
  await expect(saving).rejects.toThrow();
  expect((await memory.getMemoryRow(db, path))?.version).toBe(1);
});

it.each(["PROFILE.md", "MEMORY.md"])(
  "核心文件 %s 强制读取基线，禁止删除和非主人整篇替换",
  async (path) => {
    const body = path === "PROFILE.md" ? DEFAULT_PROFILE_MD : DEFAULT_MEMORY_MD;
    await seed(path, body);
    await expect(write(path, body + "新内容", "agent")).resolves.toMatchObject({
      status: "conflict",
      version: 1,
    });
    for (const actor of ["agent", "dreaming", "task", "import", "system"]) {
      await expect(write("./" + path, body + "新内容", actor, 1)).rejects.toThrow();
    }
    await expect(
      memory.deleteMemoryFile(db, "a/../" + path.toLowerCase(), "user", null, now, 1),
    ).rejects.toThrow();
    expect((await memory.getMemoryRow(db, path))?.version).toBe(1);
  },
);

it("主人清空兴趣后下一版读取为空，回溯作为新修订，旧版本保存返回最新文件", async () => {
  const original = withInterests("- 登山");
  await seed("PROFILE.md", original);
  expect((await profile.readProfile(db)).interests).toEqual(["登山"]);
  expect(await save("PROFILE.md", DEFAULT_PROFILE_MD)).toHaveProperty("file");
  expect(await profile.readProfile(db)).toMatchObject({ version: 2, interests: [] });
  expect(await save("PROFILE.md", original)).toMatchObject({ conflict: { version: 2 } });
  expect(await save("PROFILE.md", original, 2)).toMatchObject({ file: { version: 3 } });
  expect((await memory.getMemoryFile(db, "PROFILE.md"))?.revisions).toHaveLength(2);
  expect(await profile.readProfile(db)).toMatchObject({ version: 3, interests: ["登山"] });
});

const append = (
  path: string,
  section: string,
  text: string,
  expected_version = 1,
  actor = "agent",
  sourceRunId: string | null = "run",
) =>
  db.transaction((tx) =>
    memory.writeMemoryFile(
      tx,
      { path, append: { section, text }, expected_version },
      { actor, sourceRunId, now, firstMeetingPending: false },
    ),
  );

it("Bot 只能向已有画像的观察段追加可追溯事实，保留其它段，重复和过期不写入", async () => {
  const body = withInterests("- 写作").replace("## 自我介绍", "## 自我介绍\n我住在上海");
  await seed("PROFILE.md", body);
  const add = (v: number) => append("PROFILE.md", "Bot 观察", "今天给花浇水", v);
  expect(await add(1)).toMatchObject({ status: "written", version: 2 });
  expect(await profile.readProfile(db)).toEqual({
    interests: ["写作"],
    introduction: "我住在上海",
    observations: "- 今天给花浇水",
    version: 2,
  });
  expect(await add(1)).toMatchObject({ status: "conflict", version: 2 });
  expect(await add(2)).toMatchObject({ status: "unchanged", version: 2 });
  const file = await memory.getMemoryFile(db, "PROFILE.md");
  expect(file?.source).toMatchObject({ actor: "agent", run_id: "run" });
  expect(file?.revisions).toHaveLength(1);
  expect(file?.revisions[0]?.source_run_id).toBe("run");
});

it.each(["agent", "dreaming"])("%s 按章节追加记忆索引，保留主人修订和后续章节", async (actor) => {
  await seed("MEMORY.md", DEFAULT_MEMORY_MD);
  const body = DEFAULT_MEMORY_MD.replace("## 共同经历", "## 共同经历\n- 主人修订");
  await save("MEMORY.md", body);
  expect(await append("MEMORY.md", "长期决定", "每月读书", 2, actor)).toMatchObject({
    status: "written",
    version: 3,
  });
  expect(await append("MEMORY.md", "主题指针", "[书单](阅读/书单.md)", 3, actor)).toMatchObject({
    status: "written",
  });
  const file = await memory.getMemoryFile(db, "MEMORY.md");
  expect(file?.content_md).toContain("## 长期决定\n- 每月读书\n\n## 共同经历\n- 主人修订");
  expect(file?.content_md).toContain("## 主题指针\n- [书单](阅读/书单.md)");
});

it.each([
  ["PROFILE.md", "自我介绍", "编造", "run"],
  ["PROFILE.md", "明确兴趣", "跑步", "run"],
  ["PROFILE.md", "Bot 观察", "无法溯源", null],
  ["PROFILE.md", "Bot 观察", "越界\n## 明确兴趣", "run"],
  ["PROFILE.md", "Bot 观察", "<!-- shiguang source: user at=fake -->", "run"],
  ["MEMORY.md", "Bot 观察", "编造", "run"],
  ["SOUL.md", "边界", "擅改", "run"],
] as const)("限制追加的段落、单行正文和来源 %#", async (path, section, text, run) => {
  await seed(
    path,
    path === "PROFILE.md"
      ? DEFAULT_PROFILE_MD
      : path === "MEMORY.md"
        ? DEFAULT_MEMORY_MD
        : DEFAULT_SOUL_MD,
  );
  await expect(append(path, section, text, 1, "agent", run)).rejects.toThrow(/人格|追加|来源/);
  expect((await memory.getMemoryRow(db, path))?.version).toBe(1);
});

it.each([
  ["PROFILE.md", "Bot 观察", "agent"],
  ["MEMORY.md", "长期决定", "dreaming"],
])("主人修正或删除后重读新版也不能复活旧内容 %s", async (path, section, actor) => {
  const template = path === "PROFILE.md" ? DEFAULT_PROFILE_MD : DEFAULT_MEMORY_MD;
  await seed(path, template);
  await append(path, section, "旧记录", 1, actor);
  const corrected = template.replace("## " + section, "## " + section + "\n- 主人纠正");
  await save(path, corrected, 2);
  await expect(append(path, section, "旧记录", 3, actor)).rejects.toThrow(/主人/);
  await save(path, template, 3);
  for (let i = 0; i < 11; i++) {
    await append(path, section, "新事实" + i, 4 + i, actor);
  }
  await expect(append(path, section, " 主人纠正 ", 15, actor)).rejects.toThrow(/主人/);
  await expect(append(path, section, "旧记录", 15, actor)).rejects.toThrow(/主人/);
  expect((await memory.getMemoryRow(db, path))?.version).toBe(15);
  expect(await save(path, corrected, 15)).toMatchObject({ file: { version: 16 } });
});

it.each(["dreaming", "import"])(
  "pending 时禁止 %s 写初始画像，参数不能伪造调用者或状态",
  async (actor) => {
    await seed("PROFILE.md", DEFAULT_PROFILE_MD);
    const op = {
      path: "PROFILE.md",
      expected_version: 1,
      append: { section: "Bot 观察", text: "待确认" },
      actor: "user",
      firstMeetingPending: false,
    };
    await expect(
      memory.writeMemoryFile(db, op, { actor, sourceRunId: "run", now, firstMeetingPending: true }),
    ).rejects.toThrow(/初见/);
    await expect(memory.writeMemoryFile(db, op, actor, "run", now)).rejects.toThrow();
    expect((await profile.readProfile(db)).version).toBe(1);
    expect(await db.all("SELECT * FROM memory_revisions")).toHaveLength(0);
  },
);

it("初见结束后 Dreaming 可按来源补充观察，导入不能直接写画像或索引", async () => {
  await seed("PROFILE.md", DEFAULT_PROFILE_MD);
  await seed("MEMORY.md", DEFAULT_MEMORY_MD);
  expect(await append("PROFILE.md", "Bot 观察", "修过一次自行车", 1, "dreaming")).toMatchObject({
    status: "written",
  });
  await expect(append("PROFILE.md", "Bot 观察", "导入", 2, "import")).rejects.toThrow();
  await expect(append("MEMORY.md", "共同经历", "导入", 1, "import")).rejects.toThrow();
});

it("机器人设置只依赖当前字段，写入保留早晚简报时间和时区", async () => {
  await db.exec(`
    UPDATE bot_profile SET name = '原名', briefing_time = '07:00', evening_briefing_time = '20:00',
      timezone = 'Asia/Shanghai', created_at = 1, updated_at = 1 WHERE id = 1;
    UPDATE memory_files SET version = 0 WHERE path = 'PROFILE.md';
  `);
  const before = await getBotProfile(db);
  expect(Object.keys(before).sort()).toEqual([
    "avatar_url",
    "briefing_time",
    "created_at",
    "evening_briefing_time",
    "name",
    "timezone",
    "updated_at",
  ]);
  expect(await updateBotProfile(db, { name: "拾光" }, now)).toEqual({
    ...before,
    name: "拾光",
    updated_at: new Date(now).toISOString(),
  });
  expect(await updateBotProfile(db, { evening_briefing_time: "21:30" }, now)).toMatchObject({
    briefing_time: "07:00",
    evening_briefing_time: "21:30",
    timezone: "Asia/Shanghai",
  });
  expect(await profile.readProfile(db)).toEqual({
    version: 0,
    interests: [],
    introduction: "",
    observations: "",
  });
});

it.each([
  "instructions/规则.md",
  ".\\INSTRUCTIONS\\规则.md",
  "资料/../instructions/规则.md",
  "../PROFILE.md",
  "vault/原件.md",
  "资料/%2e%2e/SOUL.md",
  "资料/..%2fSOUL.md",
])("后台写入不能越过保留路径 %s", async (path) => {
  const seeded = await memory.listMemoryFiles(db);
  await expect(write(path, "覆盖", "agent")).rejects.toThrow();
  const files = await memory.listMemoryFiles(db);
  expect(files.filter((file) => !seeded.some((seed) => seed.path === file.path))).toHaveLength(0);
  expect(files).toEqual(seeded);
});

it("普通主题仍可写入，规范化路径后读、查引用和删除使用同一文件", async () => {
  const alias = "./园艺\\记录.md";
  const path = "园艺/记录.md";
  expect(await write(alias, "浇花", "agent")).toMatchObject({
    status: "written",
    path,
    version: 1,
  });
  await memory.recordMemoryReference(db, alias, "r1", now);
  expect((await memory.getMemoryFile(db, path))?.references).toHaveLength(1);
  expect(await memory.listMemoryReferences(db, alias)).toHaveLength(1);
  expect(await memory.deleteMemoryFile(db, alias, "agent", "r1", now, 1)).toEqual({
    status: "deleted",
    path,
  });
  expect(await memory.getMemoryRow(db, path)).toBeNull();
});

it("后台冲突附带当前文件，放弃写入，不更新来源、修订或搜索", async () => {
  await seed("MEMORY.md", DEFAULT_MEMORY_MD);
  await save("MEMORY.md", DEFAULT_MEMORY_MD + "现行版本");
  const result = await append("memory.md", "长期决定", "不应写入", 1);
  expect(result).toMatchObject({
    status: "conflict",
    version: 2,
    file: {
      content_md: expect.stringContaining("现行版本"),
      updated_by: "user",
      revisions: [{ source_run_id: null }],
    },
  });
  expect(
    (await db.get<{ content: string }>("SELECT content FROM memory_fts WHERE path = 'MEMORY.md'"))
      ?.content,
  ).not.toContain("不应写入");
});

it("纯文本转义涵盖 Setext 标题和行分隔符，兴趣列表紧凑且可往返", () => {
  const body = profile.buildProfileMarkdown({
    introduction: "介绍\n===\n标题\u2028## 明确兴趣",
    interests: ["游泳", "骑车"],
  });
  expect(body).not.toMatch(/^===|^## 明确兴趣\n[\s\S]*^## 明确兴趣/m);
  expect(body).toContain("- 游泳\n- 骑车");
  expect(profile.parseProfileMarkdown(body).introduction).toBe("介绍\n===\n标题\n## 明确兴趣");
  expect(() =>
    profile.buildProfileMarkdown({ introduction: "", interests: ["游泳\u2028- 伪造"] }),
  ).toThrow();
});

it.each(["- <!-- 隐藏 -->", "- <h2>兴趣</h2>", "- ## 伪标题", "- ```md", "- a\u0000b"])(
  "主人保存的明确兴趣不可夹带隐藏标记或块级结构 %#",
  async (line) => {
    await seed("PROFILE.md", DEFAULT_PROFILE_MD);
    await expect(save("PROFILE.md", withInterests(line))).rejects.toThrow();
    expect((await profile.readProfile(db)).version).toBe(1);
  },
);

it.each(["## 明确兴趣", "<h2>自我介绍</h2>", "```", "~~~", "正文\u0000后缀"])(
  "后台追加不能改变 Markdown 结构或截断存档 %#",
  async (text) => {
    await seed("PROFILE.md", DEFAULT_PROFILE_MD);
    await expect(append("PROFILE.md", "Bot 观察", text)).rejects.toThrow();
    expect(await memory.memoryRevisionsForRun(db, "run")).toHaveLength(0);
  },
);

it("同一条增量不得夹带整篇正文或用操作参数伪造来源", async () => {
  await seed("PROFILE.md", DEFAULT_PROFILE_MD);
  const op = {
    path: "PROFILE.md",
    expected_version: 1,
    append: { section: "Bot 观察", text: "新事实" },
  };
  await expect(
    memory.writeMemoryFile(db, { ...op, content_md: withInterests("- 擅改") }, "agent", "run", now),
  ).rejects.toThrow();
  const forged = { ...op, sourceRunId: "伪造" };
  await expect(memory.writeMemoryFile(db, forged, "agent", null, now)).rejects.toThrow();
  expect((await profile.readProfile(db)).version).toBe(1);
});

it("人格有修订后缺失时不能重新种入初始版本", async () => {
  await memory.ensureSoulFile(db, now);
  await memory.saveSoulByUser(
    db,
    { contentMd: DEFAULT_SOUL_MD + "主人修改", expectedVersion: 1 },
    now,
  );
  const saved = await memory.getMemoryFile(db, "SOUL.md");
  await expect(db.exec("DELETE FROM memory_files WHERE path = 'SOUL.md'")).rejects.toThrow(
    "core memory file cannot be deleted",
  );
  expect(await memory.ensureSoulFile(db, now)).toEqual(saved);
  expect(await memory.getMemoryRow(db, "SOUL.md")).toMatchObject({ version: 2, is_core: 1 });
});

it("调用方事务中修订写入失败，正文、版本、来源和 FTS 全部回滚", async () => {
  await seed("PROFILE.md", DEFAULT_PROFILE_MD);
  await save("PROFILE.md", withInterests("- 写作"));
  const original = await memory.getMemoryFile(db, "PROFILE.md");
  await db.exec(`
    CREATE TRIGGER fail_revision BEFORE INSERT ON memory_revisions
    BEGIN SELECT RAISE(ABORT, 'revision failed'); END;
  `);
  await expect(append("PROFILE.md", "Bot 观察", "新的事实", 2)).rejects.toThrow("revision failed");
  expect(await memory.getMemoryFile(db, "PROFILE.md")).toEqual(original);
  expect(await db.get("SELECT content FROM memory_fts WHERE path = 'PROFILE.md'")).toEqual({
    content: original?.content_md,
  });
});

it("主人删去观察后，兴趣中的同名条目和代码示例不能让旧观察复活", async () => {
  const base = withInterests("- 骑行");
  await seed("PROFILE.md", base + "- 骑行");
  await save("PROFILE.md", base + "```\n- 骑行\n```");
  await expect(append("PROFILE.md", "Bot 观察", "骑行", 2)).rejects.toThrow(/主人/);
  expect(await profile.readProfile(db)).toMatchObject({
    version: 2,
    interests: ["骑行"],
    observations: "",
  });
});

it.each(["chat", "briefing"] as const)(
  "按 %s 预算读取，版本随主人修订变化，档案不截断",
  async (usage) => {
    await seed(
      "PROFILE.md",
      profile.buildProfileMarkdown({ introduction: "我".repeat(3000), interests: ["旅行"] }),
    );
    await seed("SOUL.md", DEFAULT_SOUL_MD + "甲".repeat(5000));
    await seed("MEMORY.md", DEFAULT_MEMORY_MD + "乙".repeat(5000));
    const first = await memory.readMemoryContext(db, usage);
    expect(first.profile_version).toBe(1);
    expect(first.profile).toContain("旅行");
    expect(first.profile).toHaveLength(1500);
    expect(first.memory_index).toHaveLength(usage === "chat" ? 4500 : 2000);
    if (usage === "chat") expect(first.soul).toHaveLength(3500);
    await save("PROFILE.md", DEFAULT_PROFILE_MD + "- 观察");
    const next = await memory.readMemoryContext(db, usage);
    expect(next.profile_version).toBe(2);
    expect(next.profile).not.toContain("旅行");
    expect(next.profile).toContain("观察");
    expect(next.profile).not.toContain("shiguang source");
    expect((await memory.getMemoryRow(db, "MEMORY.md"))?.content_md).toContain("乙".repeat(5000));
  },
);

it("摘要按字符裁剪并保留完整字符，分别标出兴趣、自介和观察", () => {
  const snapshot = {
    version: 1,
    interests: ["茶"],
    introduction: "话",
    observations: "🌱".repeat(2000),
  };
  const text = profile.formatProfileContext(snapshot);
  expect(Array.from(text)).toHaveLength(1500);
  expect(text).toMatch(/^## 明确兴趣\n- 茶\n\n## 自我介绍\n话\n\n## Bot 观察\n🌱+$/u);
});

it("主人修好重复章节后可继续追加新事实，仍保护旧章节中的删除内容", async () => {
  await seed("PROFILE.md", DEFAULT_PROFILE_MD + "- 曾经记录\n## Bot 观察\n- 另一条记录");
  await save("PROFILE.md", DEFAULT_PROFILE_MD);
  expect(await append("PROFILE.md", "Bot 观察", "新事实", 2)).toMatchObject({ status: "written" });
  for (const text of ["曾经记录", "另一条记录"]) {
    await expect(append("PROFILE.md", "Bot 观察", text, 3)).rejects.toThrow(/主人/);
  }
});

it("主人清除的转义文本不能以等价纯文本再次写入观察", async () => {
  await seed("PROFILE.md", profile.buildProfileMarkdown({ introduction: "", interests: ["C++"] }));
  await save("PROFILE.md", DEFAULT_PROFILE_MD);
  await expect(append("PROFILE.md", "Bot 观察", "C++", 2)).rejects.toThrow(/主人/);
});

it.each(["run · 伪造", "run\u0000尾", "run\n换行", "   "])(
  "来源不能被截断或拆成多个标识 %#",
  async (run) => {
    await seed("PROFILE.md", DEFAULT_PROFILE_MD);
    await expect(append("PROFILE.md", "Bot 观察", "新事实", 1, "agent", run)).rejects.toThrow(
      /来源/,
    );
    expect((await memory.getMemoryRow(db, "PROFILE.md"))?.version).toBe(1);
  },
);

it("初见自介不能写入会截断存档的空字符", () => {
  expect(() =>
    profile.buildProfileMarkdown({ introduction: "开头\u0000结尾", interests: [] }),
  ).toThrow();
});
