import { expect, test as base, type Page } from "@playwright/test";
import { startIsolatedAppServer, type IsolatedAppServer } from "./harness";

const test = base.extend<{ appServer: IsolatedAppServer }>({
  // eslint-disable-next-line no-empty-pattern
  appServer: async ({}, use) => {
    const server = await startIsolatedAppServer();
    try {
      await use(server);
    } finally {
      await server.stop();
    }
  },
});

async function loginWithPasscode(page: Page, baseUrl: string, passcode: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("登录口令").fill(passcode);
  await page.getByRole("button", { name: "进入" }).click();
}

async function skipOnboarding(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/welcome$/);
  await page.getByRole("button", { name: "跳过初见" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("跳过初见？");
  await page.getByRole("button", { name: "跳过", exact: true }).click();
  await expect(page).toHaveURL(/\/chat$/);
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected on ${contextLabel}: scrollWidth=${metrics.scrollWidth} innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

async function assertChatInputFocus(page: Page, contextLabel: string): Promise<void> {
  const input = page.getByPlaceholder("和拾光聊天");
  await input.click();
  await expect(input, `Chat composer did not receive focus on ${contextLabel}`).toBeFocused();
  const box = await input.boundingBox();
  const viewport = page.viewportSize();
  expect(box, `Chat composer boundingBox missing on ${contextLabel}`).not.toBeNull();
  expect(viewport, `Viewport size missing on ${contextLabel}`).not.toBeNull();
  expect(
    box!.y + box!.height,
    `Focused chat composer clipped vertically on ${contextLabel}`,
  ).toBeLessThanOrEqual(viewport!.height);
  expect(
    box!.x + box!.width,
    `Focused chat composer clipped horizontally on ${contextLabel}`,
  ).toBeLessThanOrEqual(viewport!.width);
}

test.describe("Core user flows", () => {
  test("enforces real passcode auth, onboarding skip, persistence, and review re-entry", async ({
    page,
    appServer,
  }) => {
    const unauthRes = await page.request.get(`${appServer.baseUrl}/api/bootstrap`);
    expect(unauthRes.status()).toBe(401);

    await page.goto(appServer.baseUrl);
    await expect(page).toHaveURL(/\/login$/);

    await page.getByLabel("登录口令").fill("wrong-passcode");
    await page.getByRole("button", { name: "进入" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "口令不正确" })).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);

    await page.getByLabel("登录口令").fill(appServer.passcode);
    await page.getByRole("button", { name: "进入" }).click();
    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("初次见面");

    await skipOnboarding(page);
    await expect(page.getByLabel("上下文面板")).toBeVisible();

    // Refresh stays authenticated and does not force onboarding again.
    await page.reload();
    await expect(page).toHaveURL(/\/chat$/);
    await expect(page.getByLabel("上下文面板")).toBeVisible();

    // Re-enter onboarding in review mode from Settings -> General, then return cleanly.
    await page.getByRole("button", { name: "助手设置" }).click();
    await expect(page).toHaveURL(/\/settings/);
    await page.getByRole("tab", { name: "通用" }).click();
    await page.getByRole("link", { name: "重新进入初见" }).click();
    await expect(page).toHaveURL(/\/welcome\?mode=review$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("初次见面");

    await page.getByRole("button", { name: "返回" }).click();
    await expect(page).toHaveURL(/\/chat$/);
  });

  test("completes onboarding, gets chat reply, captures silent moment without extra inference after refresh", async ({
    page,
    appServer,
  }) => {
    await loginWithPasscode(page, appServer.baseUrl, appServer.passcode);
    await expect(page).toHaveURL(/\/welcome$/);

    // Screen 1/8: owner display name
    await page.getByLabel("你的称呼").fill("测试旅人");
    await page.getByRole("button", { name: "继续" }).click();

    // Screen 2/8: bot name (reflects owner name)
    await expect(page.getByRole("heading", { level: 1 })).toContainText("测试旅人");
    await page.getByLabel("助手名字").fill("小光");
    await page.getByRole("button", { name: "继续" }).click();

    // Screen 3/8: avatar selection
    await page.getByRole("button", { name: "小狐" }).click();
    await expect(page.getByRole("button", { name: "小狐" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: "继续" }).click();

    // Screen 4/8: interests
    await page.getByRole("button", { name: "摄影" }).click();
    await expect(page.getByRole("button", { name: "摄影" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: "继续" }).click();

    // Screen 5/8: model step (mock env defers cleanly via 稍后设置)
    await expect(page.getByRole("heading", { level: 1 })).toContainText("连接模型");
    await page.getByLabel("稍后设置").click();

    // Screen 6/8: machine step
    await expect(page.getByRole("heading", { level: 1 })).toContainText("连接你的 Linux 电脑");
    await page.getByRole("button", { name: "以后再说" }).click();

    // Screen 7/8: profile preview
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "测试旅人，这是我刚认识的你。",
    );
    await expect(page.getByLabel("初步了解")).toContainText("摄影");
    await page.getByRole("button", { name: "继续" }).click();

    // Screen 8/8: start
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "测试旅人，我们从今天开始吧。",
    );
    await page.getByRole("button", { name: "开始" }).click();
    await expect(page).toHaveURL(/\/chat$/);

    const bootstrapRes = await page.request.get(`${appServer.baseUrl}/api/bootstrap`);
    expect(bootstrapRes.ok()).toBe(true);
    const bootstrap = (await bootstrapRes.json()) as {
      owner: { display_name: string };
      bot: { name: string };
      needs_onboarding: boolean;
      onboarding_status: string;
    };
    expect(bootstrap.owner.display_name).toBe("测试旅人");
    expect(bootstrap.bot.name).toBe("小光");
    expect(bootstrap.needs_onboarding).toBe(false);
    expect(bootstrap.onboarding_status).toBe("completed");

    // Re-enter from Settings -> General in review mode after full completion.
    await page.getByRole("button", { name: "助手设置" }).click();
    await page.getByRole("tab", { name: "通用" }).click();
    await page.getByRole("link", { name: "重新进入初见" }).click();
    await expect(page).toHaveURL(/\/welcome\?mode=review$/);
    await page.getByRole("button", { name: "返回" }).click();
    await expect(page).toHaveURL(/\/chat$/);

    // Real UI chat message -> deterministic mock model reply via Worker + DO Harness + Outbox.
    const chatPrompt = "合成对话：今天傍晚在河边散步";
    await page.getByPlaceholder("和小光聊天").fill(chatPrompt);
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByText(chatPrompt).first()).toBeVisible();
    await expect(page.getByText(`你刚才说：「${chatPrompt}」`)).toBeVisible();

    // Record AI inference baseline right before silent Moment capture.
    const usageBeforeRes = await page.request.get(`${appServer.baseUrl}/api/settings/usage`);
    expect(usageBeforeRes.ok()).toBe(true);
    const usageBefore = (await usageBeforeRes.json()) as {
      today: { calls: number; total_tokens: number };
    };
    expect(usageBefore.today.calls).toBeGreaterThanOrEqual(1);
    expect(usageBefore.today.total_tokens).toBeGreaterThan(0);

    const inspectorBeforeRes = await page.request.get(
      `${appServer.baseUrl}/api/inspector/overview`,
    );
    expect(inspectorBeforeRes.ok()).toBe(true);
    const inspectorBefore = (await inspectorBeforeRes.json()) as {
      run_traces: unknown[];
      outbox_recent: unknown[];
    };

    // Silent Moment capture via UI FAB + NewMomentSheet.
    const momentText = "合成一刻：雨后街道的晚霞倒影";
    await page.getByRole("button", { name: "记下一刻" }).click();
    await expect(page.getByRole("heading", { name: "记下一刻" })).toBeVisible();
    await page.getByPlaceholder("记下此刻的想法，支持 #标签…").fill(momentText);
    await page.getByRole("button", { name: "保存" }).click();

    await expect(page.getByRole("heading", { name: "记下一刻" })).toBeHidden();
    await expect(page.getByText(momentText)).toHaveCount(1);

    // Navigate across right-panel tabs and back to 拾光.
    await page.getByRole("tab", { name: "简报" }).click();
    await expect(page).toHaveURL(/\/briefing$/);
    await page.getByRole("tab", { name: "拾光" }).click();
    await expect(page).toHaveURL(/\/stream$/);
    await expect(page.getByText(momentText)).toHaveCount(1);

    // Page refresh: Moment appears once, chat reply persists, and ZERO extra AI inference occurred.
    await page.reload();
    await expect(page).toHaveURL(/\/stream$/);
    await expect(page.getByText(momentText)).toHaveCount(1);
    await expect(page.getByText(`你刚才说：「${chatPrompt}」`)).toBeVisible();

    const usageAfterRes = await page.request.get(`${appServer.baseUrl}/api/settings/usage`);
    expect(usageAfterRes.ok()).toBe(true);
    const usageAfter = (await usageAfterRes.json()) as {
      today: { calls: number; total_tokens: number };
    };
    expect(usageAfter.today.calls).toBe(usageBefore.today.calls);
    expect(usageAfter.today.total_tokens).toBe(usageBefore.today.total_tokens);

    const inspectorAfterRes = await page.request.get(`${appServer.baseUrl}/api/inspector/overview`);
    expect(inspectorAfterRes.ok()).toBe(true);
    const inspectorAfter = (await inspectorAfterRes.json()) as {
      run_traces: unknown[];
      outbox_recent: unknown[];
    };
    expect(inspectorAfter.run_traces.length).toBe(inspectorBefore.run_traces.length);
    expect(inspectorAfter.outbox_recent.length).toBe(inspectorBefore.outbox_recent.length);
  });

  test("verifies two-column vs single-column layout, back navigation, and zero horizontal overflow across viewports", async ({
    page,
    appServer,
  }) => {
    await loginWithPasscode(page, appServer.baseUrl, appServer.passcode);
    await skipOnboarding(page);

    // Seed one synthetic Moment for realistic stream card layout checks across viewports.
    const syntheticMoment = "合成视口样本：记录一段安静的午后散步与咖啡香气 #日常";
    await page.getByRole("button", { name: "记下一刻" }).click();
    await page.getByPlaceholder("记下此刻的想法，支持 #标签…").fill(syntheticMoment);
    await page.getByRole("button", { name: "保存" }).click();
    await expect(page.getByText("记录一段安静的午后散步与咖啡香气")).toHaveCount(1);

    // 1. Desktop 1440x900: two-column layout, no mobile nav, back navigation, zero overflow.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${appServer.baseUrl}/chat`);
    await expect(page.getByPlaceholder("和拾光聊天")).toBeVisible();
    await expect(page.getByLabel("上下文面板")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "移动端导航" })).toHaveCount(0);

    const desktopChatBox = await page.getByPlaceholder("和拾光聊天").boundingBox();
    const desktopPanelBox = await page.getByLabel("上下文面板").boundingBox();
    expect(desktopChatBox).not.toBeNull();
    expect(desktopPanelBox).not.toBeNull();
    expect(desktopPanelBox!.x).toBeGreaterThan(desktopChatBox!.x);
    await assertChatInputFocus(page, "1440x900 /chat");

    for (const tab of ["简报", "交付", "记忆", "拾光"] as const) {
      await page.getByRole("tab", { name: tab }).click();
      await assertNoHorizontalOverflow(page, `1440x900 tab:${tab}`);
    }

    await page.getByRole("button", { name: "打开拾光主页" }).click();
    await expect(page).toHaveURL(/\/tasks$/);
    await assertNoHorizontalOverflow(page, "1440x900 /tasks");

    await page.getByRole("button", { name: "助手设置" }).click();
    await expect(page).toHaveURL(/\/settings/);
    await expect(page.getByRole("tablist", { name: "设置分组" })).toBeVisible();
    await assertNoHorizontalOverflow(page, "1440x900 /settings");
    await page.getByRole("button", { name: "返回" }).click();
    await expect(page).toHaveURL(/\/tasks$/);

    // 2. Desktop boundary 960x768: still two-column layout, back navigation, zero overflow.
    await page.setViewportSize({ width: 960, height: 768 });
    await page.goto(`${appServer.baseUrl}/chat`);
    await expect(page.getByPlaceholder("和拾光聊天")).toBeVisible();
    await expect(page.getByLabel("上下文面板")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "移动端导航" })).toHaveCount(0);

    const boundaryChatBox = await page.getByPlaceholder("和拾光聊天").boundingBox();
    const boundaryPanelBox = await page.getByLabel("上下文面板").boundingBox();
    expect(boundaryChatBox).not.toBeNull();
    expect(boundaryPanelBox).not.toBeNull();
    expect(boundaryPanelBox!.x).toBeGreaterThan(boundaryChatBox!.x);
    await assertChatInputFocus(page, "960x768 /chat");
    await assertNoHorizontalOverflow(page, "960x768 /chat");

    await page.getByRole("tab", { name: "记忆" }).click();
    await expect(page).toHaveURL(/\/memories$/);
    await assertNoHorizontalOverflow(page, "960x768 /memories");

    await page.getByRole("button", { name: "助手设置" }).click();
    await expect(page).toHaveURL(/\/settings/);
    await assertNoHorizontalOverflow(page, "960x768 /settings");
    await page.getByRole("button", { name: "返回" }).click();
    await expect(page).toHaveURL(/\/memories$/);

    // 3. Mobile 375x812: single-column layout, bottom nav, two-step settings back nav, zero overflow.
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${appServer.baseUrl}/chat`);
    await expect(page.getByLabel("上下文面板")).toHaveCount(0);
    const mobileNav = page.getByRole("navigation", { name: "移动端导航" });
    await expect(mobileNav).toBeVisible();
    await assertChatInputFocus(page, "375x812 /chat");
    await assertNoHorizontalOverflow(page, "375x812 /chat");

    await mobileNav.getByRole("link", { name: "简报" }).click();
    await expect(page).toHaveURL(/\/briefing$/);
    await assertNoHorizontalOverflow(page, "375x812 /briefing");

    await mobileNav.getByRole("link", { name: "拾光" }).click();
    await expect(page).toHaveURL(/\/stream$/);
    await assertNoHorizontalOverflow(page, "375x812 /stream");

    await mobileNav.getByRole("link", { name: "记忆" }).click();
    await expect(page).toHaveURL(/\/memories$/);
    await assertNoHorizontalOverflow(page, "375x812 /memories");

    await mobileNav.getByRole("link", { name: "聊天" }).click();
    await expect(page).toHaveURL(/\/chat$/);
    await assertNoHorizontalOverflow(page, "375x812 /chat return");

    // Mobile Settings: bottom nav hidden, section -> back to list -> back to chat.
    await page.getByRole("button", { name: "助手设置" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole("navigation", { name: "移动端导航" })).toHaveCount(0);
    await assertNoHorizontalOverflow(page, "375x812 /settings list");

    await page.getByRole("button", { name: "通用" }).click();
    await expect(page).toHaveURL(/\/settings\?section=general$/);
    await assertNoHorizontalOverflow(page, "375x812 /settings?section=general");

    await page.getByRole("button", { name: "返回" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await page.getByRole("button", { name: "返回" }).click();
    await expect(page).toHaveURL(/\/chat$/);
  });
});
