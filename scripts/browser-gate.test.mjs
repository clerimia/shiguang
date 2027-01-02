import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { evaluateGate, REQUIRED_CI_JOBS } from "./ci-gate.mjs";

const require = createRequire(import.meta.url);
const api = JSON.stringify(require.resolve("@playwright/test"));
// 独立列出七条既有旅程，同时核验 reporter.ts 未放宽清单或改为前缀匹配。
const REQUIRED_JOURNEYS = [
  {
    file: "core-flows.spec.ts",
    suite: "Core user flows",
    title: "enforces real passcode auth, onboarding skip, persistence, and review re-entry",
  },
  {
    file: "core-flows.spec.ts",
    suite: "Core user flows",
    title:
      "completes onboarding, gets chat reply, captures silent moment without extra inference after refresh",
  },
  {
    file: "core-flows.spec.ts",
    suite: "Core user flows",
    title:
      "verifies two-column vs single-column layout, back navigation, and zero horizontal overflow across viewports",
  },
  {
    file: "pwa-offline.spec.ts",
    suite: "PWA safe update & offline compatibility (#23)",
    title:
      "upgrades legacy v1 IndexedDB queue preserving original ID and occurred_at with zero extra AI inference",
  },
  {
    file: "pwa-offline.spec.ts",
    suite: "PWA safe update & offline compatibility (#23)",
    title: "queues text moment offline, refuses attachment downgrade, and syncs once on reconnect",
  },
  {
    file: "pwa-offline.spec.ts",
    suite: "PWA safe update & offline compatibility (#23)",
    title:
      "recovers from stale lazy chunk failure and 426 API mismatch without white screen or wiping IndexedDB",
  },
  {
    file: "pwa-offline.spec.ts",
    suite: "PWA safe update & offline compatibility (#23)",
    title:
      "handles future DB rollback version gracefully and registers sw.js without caching /api/*",
  },
];

function writeSuite(root, { mutate, configExtras = "" } = {}) {
  const config = path.join(root, "playwright.config.ts");
  fs.writeFileSync(
    config,
    `import config from ${JSON.stringify(path.resolve("playwright.config.ts"))};
    export default { ...config, testDir: __dirname, outputDir: __dirname + '/out'${configExtras} };`,
  );
  const files = new Map();
  for (const journey of REQUIRED_JOURNEYS) {
    const suites = files.get(journey.file) ?? new Map();
    const tests = suites.get(journey.suite) ?? [];
    tests.push({ ...journey, body: "" });
    suites.set(journey.suite, tests);
    files.set(journey.file, suites);
  }
  const normalized = new Map(
    [...files.entries()].map(([file, suites]) => [
      file,
      [...suites.entries()].map(([suite, tests]) => ({ suite, tests })),
    ]),
  );
  if (mutate) mutate(normalized);
  for (const [file, suites] of normalized) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const lines = [`const { test, expect } = require(${api});`];
    for (const { suite, tests } of suites) {
      lines.push(`test.describe(${JSON.stringify(suite)}, () => {`);
      for (const item of tests) {
        const fn = item.modifier ? `test.${item.modifier}` : "test";
        lines.push(`  ${fn}(${JSON.stringify(item.title)}, () => { ${item.body ?? ""} });`);
      }
      lines.push("});");
    }
    fs.writeFileSync(full, lines.join("\n"));
  }
  return config;
}

function runPlaywright(root, config, { full, args = [] } = {}) {
  const env = { ...process.env };
  delete env.CI;
  if (full) env.SHIGUANG_FULL_E2E = "1";
  else delete env.SHIGUANG_FULL_E2E;
  return spawnSync(
    process.execPath,
    [require.resolve("@playwright/test/cli"), "test", "--config", config, ...args],
    { cwd: root, encoding: "utf8", env },
  );
}

test("允许定向复跑，完整入口核验精确唯一旅程身份、真实成功与重试策略", (t) => {
  const makeRoot = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journey-selection-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  // 全部 7 条精确旅程通过 -> 0；定向复跑单文件 -> 0
  const okRoot = makeRoot();
  const okCfg = writeSuite(okRoot);
  const fullOk = runPlaywright(okRoot, okCfg, { full: true });
  assert.equal(fullOk.status, 0, fullOk.stdout + fullOk.stderr);
  const focused = runPlaywright(okRoot, okCfg, { full: false, args: ["core-flows.spec.ts"] });
  assert.equal(focused.status, 0, focused.stdout + focused.stderr);

  // 保留重试策略：首次失败、重试通过仍计真实通过
  const retryRoot = makeRoot();
  const marker = path.join(retryRoot, "retried.flag");
  const retryCfg = writeSuite(retryRoot, {
    configExtras: ", retries: 1",
    mutate(files) {
      files.get("core-flows.spec.ts")[0].tests[0].body = `
        const fs = require("node:fs");
        if (!fs.existsSync(${JSON.stringify(marker)})) {
          fs.writeFileSync(${JSON.stringify(marker)}, "1");
          expect(1).toBe(2);
        }`;
    },
  });
  const retryRun = runPlaywright(retryRoot, retryCfg, { full: true });
  assert.equal(retryRun.status, 0, retryRun.stdout + retryRun.stderr);

  // 拦截缺失、近似标题、错误分组、嵌套路径、重复、跳过、静态/动态 test.fail 与本地 only
  for (const [label, mutate, expectedCount] of [
    ["缺失旅程", (files) => files.get("core-flows.spec.ts")[0].tests.pop(), 1],
    [
      "近似前缀标题",
      (files) => {
        files.get("core-flows.spec.ts")[0].tests[0].title += " extra";
      },
      1,
    ],
    [
      "错误分组名称",
      (files) => {
        files.get("core-flows.spec.ts")[0].suite = "Other suite";
      },
      undefined,
    ],
    [
      "嵌套子目录同名文件",
      (files) => {
        files.set("nested/core-flows.spec.ts", files.get("core-flows.spec.ts"));
        files.delete("core-flows.spec.ts");
      },
      undefined,
    ],
    [
      "重复必需旅程",
      (files) => {
        const list = files.get("core-flows.spec.ts")[0].tests;
        list.push({ ...list[0] });
      },
      undefined,
    ],
    [
      "静态跳过",
      (files) => {
        files.get("pwa-offline.spec.ts")[0].tests[0].modifier = "skip";
      },
      1,
    ],
    [
      "运行时跳过",
      (files) => {
        files.get("pwa-offline.spec.ts")[0].tests[0].body = "test.skip(true);";
      },
      1,
    ],
    [
      "静态预期失败",
      (files) => {
        const item = files.get("core-flows.spec.ts")[0].tests[0];
        item.modifier = "fail";
        item.body = "expect(1).toBe(2);";
      },
      1,
    ],
    [
      "动态预期失败",
      (files) => {
        files.get("core-flows.spec.ts")[0].tests[0].body = "test.fail(); expect(1).toBe(2);";
      },
      1,
    ],
  ]) {
    const root = makeRoot();
    const cfg = writeSuite(root, { mutate });
    const res = runPlaywright(root, cfg, { full: true });
    assert.equal(res.status, 1, `${label} 不应通过: ${res.stdout}${res.stderr}`);
    if (expectedCount !== undefined) {
      assert.match(res.stderr, new RegExp(`（${expectedCount} 项）`), `${label}: ${res.stderr}`);
    }
  }

  // 本地 only 仍被拒绝
  const onlyRoot = makeRoot();
  const onlyCfg = writeSuite(onlyRoot, {
    mutate(files) {
      files.get("core-flows.spec.ts")[0].tests[0].modifier = "only";
    },
  });
  assert.equal(runPlaywright(onlyRoot, onlyCfg, { full: true, args: ["--list"] }).status, 1);
});

test("隔离 Chromium 断言失败传至 browser 与汇总，日志不带页面内容、会话或附件", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "browser-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "playwright.config.ts");
  fs.writeFileSync(
    config,
    `import config from ${JSON.stringify(path.resolve("playwright.config.ts"))};
    export default { ...config, testDir: __dirname, outputDir: __dirname + '/out', retries: 0 };`,
  );
  fs.writeFileSync(
    path.join(root, "core-flows.spec.ts"),
    `const { test } = require(${api}); test('control', () => {});`,
  );
  fs.writeFileSync(
    path.join(root, "pwa-offline.spec.ts"),
    `const { test, expect } = require(${api});
    test('offline assertion probe', async ({ page }) => {
      await page.setContent('<title>private-sentinel</title>');
      console.log('session-sentinel');
      expect(await page.title()).toBe('expected');
    });`,
  );
  const env = { ...process.env, CI: "true" };
  delete env.SHIGUANG_FULL_E2E;
  const child = spawnSync(
    process.execPath,
    [require.resolve("@playwright/test/cli"), "test", "--config", config],
    {
      cwd: root,
      encoding: "utf8",
      env,
    },
  );
  const log = child.stdout + child.stderr;
  assert.equal(child.status, 1);
  assert.doesNotMatch(log, /private-sentinel|session-sentinel/);
  assert.match(log, /failed.*pwa-offline.spec.ts.*offline assertion probe.*expect/);
  assert.ok(
    !fs
      .readdirSync(root, { recursive: true })
      .some((file) => /\.(zip|html|png|webm|md)$/.test(file)),
  );
  const needs = Object.fromEntries(REQUIRED_CI_JOBS.map((id) => [id, { result: "success" }]));
  needs.browser.result = child.status === 0 ? "success" : "failure";
  assert.equal(evaluateGate({ needs }).failures[0].jobId, "browser");
});
