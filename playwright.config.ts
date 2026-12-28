import fs from "node:fs";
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
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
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
