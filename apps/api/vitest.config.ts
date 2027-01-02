import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          AUTH_MODE: "passcode",
          APP_ENV: "development",
          APP_PASSCODE: "test-passcode",
          SESSION_SECRET: "test-session-secret-please-change-0123456789",
          DATA_ENCRYPTION_KEY: "test-data-encryption-key-please-change-0123456789",
          DATA_ENCRYPTION_KEY_ID: "k1",
          LLM_PROVIDER: "mock",
          TIMEZONE: "Asia/Shanghai",
        },
      },
    }),
  ],
});
