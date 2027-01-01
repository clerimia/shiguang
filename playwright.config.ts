import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, defineConfig } from "@playwright/test";

function resolveChromiumChannel(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_CHANNEL) {
    return process.env.PLAYWRIGHT_CHROMIUM_CHANNEL;
  }
  if (fs.existsSync(chromium.executablePath())) {
    return undefined;
  }
  if (process.platform === "win32" || process.platform === "darwin") {
    return "chrome";
  }
  return undefined;
}

const channel = resolveChromiumChannel();

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI) || process.env.SHIGUANG_FULL_E2E === "1",
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [[require.resolve("./e2e/reporter.ts")]],
  outputDir: path.join(os.tmpdir(), `shiguang-playwright-${process.pid}-${Date.now()}`),
  preserveOutput: "never",
  use: {
    trace: "off",
    screenshot: "off",
    video: "off",
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        ...(channel ? { channel } : {}),
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
});
