import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          AUTH_MODE: "passcode",
          APP_PASSCODE: "test-passcode",
          SESSION_SECRET: "test-session-secret-please-change-0123456789",
          LLM_PROVIDER: "mock",
          ALLOW_MOCK_LLM: "true",
          TIMEZONE: "Asia/Shanghai",
        },
      },
    }),
  ],
});
