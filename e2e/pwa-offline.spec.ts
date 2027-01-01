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

async function loginAndSkipOnboarding(page: Page, server: IsolatedAppServer): Promise<void> {
  await page.goto(server.baseUrl);
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("登录口令").fill(server.passcode);
  await page.getByRole("button", { name: "进入" }).click();
  await expect(page).toHaveURL(/\/welcome$/);
  await page.getByRole("button", { name: "跳过初见" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("跳过初见？");
  await page.getByRole("button", { name: "跳过", exact: true }).click();
  await expect(page).toHaveURL(/\/chat$/);
}

async function readInferenceBaseline(page: Page, baseUrl: string) {
  const usageRes = await page.request.get(`${baseUrl}/api/settings/usage`);
  expect(usageRes.ok()).toBe(true);
  const usage = (await usageRes.json()) as { today: { calls: number; total_tokens: number } };
  const inspectorRes = await page.request.get(`${baseUrl}/api/inspector/overview`);
  expect(inspectorRes.ok()).toBe(true);
  const inspector = (await inspectorRes.json()) as { run_traces: unknown[] };
  return {
    calls: usage.today.calls,
    totalTokens: usage.today.total_tokens,
    traces: inspector.run_traces.length,
  };
}

async function seedPendingMomentsDb(
  page: Page,
  options: { version: number; keyPath: string; records: Record<string, unknown>[] },
): Promise<void> {
  await page.evaluate(async ({ version, keyPath, records }) => {
    await new Promise<void>((resolve) => {
      const del = indexedDB.deleteDatabase("shiguang_pending_moments");
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
      del.onblocked = () => resolve();
    });
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("shiguang_pending_moments", version);
      req.onupgradeneeded = () => {
        const db = req.result;
        const store = db.createObjectStore("pending_captures", { keyPath });
        for (const rec of records) {
          store.put(rec);
        }
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  }, options);
}

async function readPendingMomentsDb(page: Page): Promise<{
  version: number;
  items: Array<Record<string, unknown>>;
}> {
  return page.evaluate(async () => {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("shiguang_pending_moments");
      req.onsuccess = () => {
        const db = req.result;
        const version = db.version;
        if (!db.objectStoreNames.contains("pending_captures")) {
          db.close();
          resolve({ version, items: [] });
          return;
        }
        const tx = db.transaction("pending_captures", "readonly");
        const getAll = tx.objectStore("pending_captures").getAll();
        getAll.onsuccess = () => {
          db.close();
          resolve({ version, items: getAll.result as Array<Record<string, unknown>> });
        };
        getAll.onerror = () => {
          db.close();
          reject(getAll.error);
        };
      };
      req.onerror = () => reject(req.error);
    });
  });
}

test.describe("PWA safe update & offline compatibility (#23)", () => {
  test("upgrades legacy v1 IndexedDB queue preserving original ID and occurred_at with zero extra AI inference", async ({
    page,
    appServer,
  }) => {
    await loginAndSkipOnboarding(page, appServer);

    // Trigger one chat turn to verify baseline AI inference tracking is active.
    const prompt = "PWA 升级基线对话";
    await page.getByPlaceholder("和拾光聊天").fill(prompt);
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByText(`你刚才说：「${prompt}」`)).toBeVisible();
    const baseline = await readInferenceBaseline(page, appServer.baseUrl);
    expect(baseline.calls).toBeGreaterThanOrEqual(1);

    const legacyOccurredAt = "2026-12-20T08:15:00.000Z";
    await seedPendingMomentsDb(page, {
      version: 1,
      keyPath: "id",
      records: [
        {
          id: "legacy-evt-001",
          occurred_at: legacyOccurredAt,
          content: "旧版离线记录：海边晨光",
          tags: ["旅行"],
          pinned: true,
        },
        {
          id: "legacy-media-001",
          occurred_at: "2026-12-21T09:00:00.000Z",
          content: "旧版带图记录不得降级",
          attachments: [{ kind: "image", r2_key: "moments/owner/legacy.png" }],
        },
      ],
    });

    await page.goto(`${appServer.baseUrl}/stream`);
    await expect(page.getByText("旧版离线记录：海边晨光")).toHaveCount(1);

    // Wait for flush to persist the text moment on the server while blocking legacy media downgrade.
    await expect
      .poll(async () => {
        const res = await page.request.get(`${appServer.baseUrl}/api/moments`);
        const data = (await res.json()) as {
          items: Array<{ client_event_id: string | null; happened_at: string; content: string }>;
        };
        return data.items;
      })
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            client_event_id: "legacy-evt-001",
            happened_at: legacyOccurredAt,
            content: "旧版离线记录：海边晨光",
          }),
        ]),
      );

    const momentsRes = await page.request.get(`${appServer.baseUrl}/api/moments`);
    const moments = (await momentsRes.json()) as {
      items: Array<{ client_event_id: string | null; content: string }>;
    };
    expect(moments.items.filter((m) => m.client_event_id === "legacy-evt-001")).toHaveLength(1);
    expect(moments.items.some((m) => m.content.includes("旧版带图记录不得降级"))).toBe(false);

    // Verify DB upgraded to v2 and preserved the blocked legacy media entry without silently dropping it.
    const dbState = await readPendingMomentsDb(page);
    expect(dbState.version).toBe(2);
    expect(dbState.items).toEqual([
      expect.objectContaining({
        client_event_id: "legacy-media-001",
        blocked_media: true,
      }),
    ]);

    // Reload and confirm server-backed record appears once with zero extra AI inference.
    await page.reload();
    await expect(page.getByText("旧版离线记录：海边晨光")).toHaveCount(1);
    const after = await readInferenceBaseline(page, appServer.baseUrl);
    expect(after).toEqual(baseline);
  });

  test("queues text moment offline, refuses attachment downgrade, and syncs once on reconnect", async ({
    page,
    context,
    appServer,
  }) => {
    await loginAndSkipOnboarding(page, appServer);
    await page.goto(`${appServer.baseUrl}/stream`);
    await expect(page.getByRole("button", { name: "记下一刻" })).toBeVisible();
    const baseline = await readInferenceBaseline(page, appServer.baseUrl);

    // Capture a text-only Moment while offline -> queued in IndexedDB.
    await context.setOffline(true);
    await page.getByRole("button", { name: "记下一刻" }).click();
    await page.getByPlaceholder("记下此刻的想法，支持 #标签…").fill("断网暂存记录：雨夜书店");
    await page.getByRole("button", { name: "保存" }).click();
    await expect(page.getByRole("heading", { name: "记下一刻" })).toBeHidden();
    await expect(page.getByText("断网暂存记录：雨夜书店")).toHaveCount(1);
    await expect(page.getByText("待同步")).toBeVisible();

    const offlineDb = await readPendingMomentsDb(page);
    expect(offlineDb.items).toHaveLength(1);
    const queuedId = String(offlineDb.items[0]?.client_event_id ?? "");
    expect(queuedId.length).toBeGreaterThan(0);

    // Attempting to attach a photo while offline fails upload and NEVER creates a text-only queued item.
    await page.getByRole("button", { name: "记下一刻" }).click();
    const photoInput = page.locator('input[type="file"][accept*="image/png"]');
    await photoInput.setInputFiles({
      name: "offline-photo.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
    await page.getByRole("button", { name: "取消" }).click();

    const dbAfterMediaAttempt = await readPendingMomentsDb(page);
    expect(dbAfterMediaAttempt.items).toHaveLength(1);

    // Restore connectivity and fire multiple concurrent online signals.
    await context.setOffline(false);
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
    });

    await expect(page.getByText("待同步")).toHaveCount(0);
    await page.reload();
    await expect(page.getByText("断网暂存记录：雨夜书店")).toHaveCount(1);

    const serverRes = await page.request.get(`${appServer.baseUrl}/api/moments`);
    const serverData = (await serverRes.json()) as {
      items: Array<{ client_event_id: string | null; content: string }>;
    };
    expect(serverData.items.filter((m) => m.client_event_id === queuedId)).toHaveLength(1);
    expect(serverData.items).toHaveLength(1);

    const after = await readInferenceBaseline(page, appServer.baseUrl);
    expect(after).toEqual(baseline);
  });

  test("recovers from stale lazy chunk failure and 426 API mismatch without white screen or wiping IndexedDB", async ({
    page,
    appServer,
  }) => {
    await loginAndSkipOnboarding(page, appServer);
    // 保持待补传样本离线，避免页面挂载时的正常补传先于更新检查清空队列。
    // 只中断创建请求，页面加载、鉴权、查询和更新后的真实补传都走隔离 Worker。
    // Service Worker 可能已接管导航；其转发请求只能由 context 路由捕获。
    await page
      .context()
      .route("**/api/moments", (route) =>
        route.request().method() === "POST"
          ? route.abort("internetdisconnected")
          : route.continue(),
      );
    // 先离开会打开队列的应用文档。否则删除被阻塞时，页面可能抢先重建同版本空库，
    // 导致样本写入所依赖的 onupgradeneeded 不再触发。保留同源存储和真实登录态。
    await page.goto(`${appServer.baseUrl}/api/auth/config`);
    await seedPendingMomentsDb(page, {
      version: 2,
      keyPath: "client_event_id",
      records: [
        {
          client_event_id: "evt-survive-update",
          happened_at: "2026-12-22T12:00:00.000Z",
          created_at: "2026-12-22T12:00:00.000Z",
          content: "更新期间必须保住的离线记录",
          tags: [],
          pinned: false,
          links: [],
        },
      ],
    });
    await page.goto(`${appServer.baseUrl}/stream`);
    await expect(page.getByRole("button", { name: "记下一刻" })).toBeVisible();
    await page.getByRole("button", { name: "记下一刻" }).click();
    await page.getByPlaceholder("记下此刻的想法，支持 #标签…").fill("更新前未发送草稿内容");

    // Simulate stale page requesting removed lazy JS chunk after deploy.
    await page.route("**/assets/BriefingPage-*.js", (route) =>
      route.fulfill({ status: 404, contentType: "text/plain", body: "Not Found" }),
    );
    // Keep the draft textarea open while triggering preloadError so draft snapshot captures it.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    });
    await expect(page.getByText("发现新版本")).toBeVisible();

    const savedDraft = await page.evaluate(() =>
      sessionStorage.getItem("shiguang_preserved_drafts"),
    );
    expect(savedDraft).toContain("更新前未发送草稿内容");

    // Also close the sheet and navigate to the blocked lazy route to verify ErrorBoundary (no white screen).
    await page.getByRole("button", { name: "取消" }).click();
    await page.getByRole("tab", { name: "简报" }).click();
    await expect(page.getByText("发现新版本")).toBeVisible();
    await expect(page.getByRole("button", { name: "立即更新" })).toBeVisible();

    const dbBeforeReload = await readPendingMomentsDb(page);
    expect(dbBeforeReload.items.some((i) => i.client_event_id === "evt-survive-update")).toBe(true);

    // Unblock lazy chunk and apply update via recovery button.
    await page.unroute("**/assets/BriefingPage-*.js");
    await page.context().unroute("**/api/moments");
    await page.getByRole("button", { name: "立即更新" }).click();
    await expect(page.getByText("已保留未发送草稿")).toBeVisible();
    await page.goto(`${appServer.baseUrl}/stream`);
    await expect(page.getByText("更新期间必须保住的离线记录")).toHaveCount(1);

    // Verify 426 incompatible API response triggers non-destructive update prompt.
    await page.context().route("**/api/briefings", (route) =>
      route.fulfill({
        status: 426,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "CLIENT_UPDATE_REQUIRED", message: "请更新客户端" },
        }),
      }),
    );
    await page.getByRole("tab", { name: "简报" }).click();
    await expect(page.getByText("发现新版本")).toBeVisible();
    await page.context().unroute("**/api/briefings");
  });

  test("handles future DB rollback version gracefully and registers sw.js without caching /api/*", async ({
    page,
    appServer,
  }) => {
    await loginAndSkipOnboarding(page, appServer);
    const baseline = await readInferenceBaseline(page, appServer.baseUrl);

    // Simulate rollback: client opens a v3 database containing extra unknown metadata fields.
    await seedPendingMomentsDb(page, {
      version: 3,
      keyPath: "client_event_id",
      records: [
        {
          client_event_id: "evt-rollback-001",
          happened_at: "2026-12-19T06:45:00.000Z",
          created_at: "2026-12-19T06:45:00.000Z",
          content: "回退兼容记录：山谷雾气",
          tags: ["回退"],
          pinned: false,
          links: [],
          future_schema_field: { kept: true },
        },
      ],
    });

    await page.goto(`${appServer.baseUrl}/stream`);
    await expect(page.getByText("回退兼容记录：山谷雾气")).toHaveCount(1);

    await expect
      .poll(async () => {
        const res = await page.request.get(`${appServer.baseUrl}/api/moments`);
        const data = (await res.json()) as {
          items: Array<{ client_event_id: string | null; happened_at: string }>;
        };
        return data.items;
      })
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            client_event_id: "evt-rollback-001",
            happened_at: "2026-12-19T06:45:00.000Z",
          }),
        ]),
      );

    // Confirm service worker script serves cleanly and has safe SKIP_WAITING handling (no forced skipWaiting on install).
    const swRes = await page.request.get(`${appServer.baseUrl}/sw.js`);
    expect(swRes.ok()).toBe(true);
    const swText = await swRes.text();
    expect(swText).toContain('event.data.type === "SKIP_WAITING"');
    expect(swText).toContain('cache: "no-store"');
    expect(swText).not.toContain("deleteDatabase");

    const after = await readInferenceBaseline(page, appServer.baseUrl);
    expect(after).toEqual(baseline);
  });
});
