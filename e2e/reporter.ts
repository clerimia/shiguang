import { basename } from "node:path";
import type { Reporter, Suite, TestCase, TestResult, FullConfig } from "@playwright/test/reporter";

// Playwright 原始错误、stdout、附件可能包含页面正文和认证信息。仅输出源码位置和失败类别。
export default class JourneyReporter implements Reporter {
  private tests: TestCase[] = [];

  printsToStdio() {
    return true;
  }

  onBegin(_config: FullConfig, suite: Suite) {
    this.tests = suite.allTests();
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const file = basename(test.location.file);
    const message = result.error?.message ?? "";
    const category = /expect\(/.test(message)
      ? "expect"
      : /browserType.launch/.test(message)
        ? "Chromium"
        : /wrangler dev/.test(message)
          ? "Wrangler"
          : "";
    const line = result.error?.location?.line ?? test.location.line;
    process.stdout.write(`${result.status} ${file}:${line} ${test.title} ${category}\n`);
  }

  onError() {
    process.stderr.write("Playwright 运行异常，请核对配置、依赖和隔离环境。\n");
  }

  async onEnd() {
    // 只在统一验收和 CI 核对既有旅程，保留开发时按文件或标题定向复跑。
    if (process.env.SHIGUANG_FULL_E2E !== "1") return;
    const required = [
      ["core-flows.spec.ts", "enforces real passcode auth"],
      ["core-flows.spec.ts", "completes onboarding, gets chat reply"],
      ["core-flows.spec.ts", "verifies two-column vs single-column layout"],
      ["pwa-offline.spec.ts", "upgrades legacy v1 IndexedDB queue"],
      ["pwa-offline.spec.ts", "queues text moment offline"],
      ["pwa-offline.spec.ts", "recovers from stale lazy chunk failure"],
      ["pwa-offline.spec.ts", "handles future DB rollback version"],
    ] as const;
    const missing = required.filter(
      ([name, title]) =>
        !this.tests.some(
          (test) => basename(test.location.file) === name && test.title.startsWith(title),
        ),
    );
    if (missing.length || this.tests.some((test) => test.outcome() === "skipped")) {
      process.stderr.write(`浏览器旅程缺失或跳过 ${missing.join(" ")}\n`);
      return { status: "failed" as const };
    }
  }
}
