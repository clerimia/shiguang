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

test("允许定向复跑，完整入口拒绝部分发现及本地 only", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "journey-selection-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "playwright.config.ts");
  fs.writeFileSync(
    config,
    `import config from ${JSON.stringify(path.resolve("playwright.config.ts"))};
    export default { ...config, testDir: __dirname, outputDir: __dirname + '/out' };`,
  );
  const run = (full, ...args) =>
    spawnSync(
      process.execPath,
      [require.resolve("@playwright/test/cli"), "test", "--config", config, ...args],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, CI: undefined, SHIGUANG_FULL_E2E: full ? "1" : undefined },
      },
    );
  const spec = `const { test } = require(${JSON.stringify(require.resolve("@playwright/test"))}); test('control', () => {});`;
  for (const file of ["core-flows.spec.ts", "pwa-offline.spec.ts"])
    fs.writeFileSync(path.join(root, file), spec);
  const focused = run(false, "core-flows.spec.ts");
  assert.equal(focused.status, 0, focused.stdout + focused.stderr);
  assert.equal(run(true).status, 1);
  fs.writeFileSync(path.join(root, "core-flows.spec.ts"), spec.replace("test(", "test.only("));
  assert.equal(run(true, "--list").status, 1);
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
  const api = JSON.stringify(require.resolve("@playwright/test"));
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
  const child = spawnSync(
    process.execPath,
    [require.resolve("@playwright/test/cli"), "test", "--config", config],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CI: "true" },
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
