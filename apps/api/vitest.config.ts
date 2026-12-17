import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          APP_PASSCODE: "test-passcode",
          SESSION_SECRET: "test-session-secret-please-change-0123456789",
          LLM_PROVIDER: "mock",
          USE_WORKFLOWS: "false",
          TIMEZONE: "Asia/Shanghai",
          EMAIL_PROVIDER: "mock",
        },
        durableObjects: {
          PI_POC_HUB: { className: "PiDurablePocHub", useSQLite: true },
        },
      },
    }),
  ],
});
