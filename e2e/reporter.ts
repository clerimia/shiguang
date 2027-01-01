import path from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";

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
] as const;

function isGenuinePass(test: TestCase, attempts: TestResult[]): boolean {
  if (test.expectedStatus !== "passed") return false;
  if (
    test.annotations.some(
      (annotation) =>
        annotation.type === "fail" || annotation.type === "fixme" || annotation.type === "skip",
    )
  ) {
    return false;
  }
  const lastAttempt = attempts.at(-1);
  if (attempts.length < 1 || lastAttempt?.status !== "passed") return false;
  const outcome = test.outcome();
  return outcome === "expected" || outcome === "flaky";
}

// Playwright 原始错误、stdout、附件可能包含页面正文和认证信息。仅输出源码位置和失败类别。
export default class JourneyReporter implements Reporter {
  private rootDir = "";
  private tests: TestCase[] = [];
  private attempts = new Map<string, TestResult[]>();

  printsToStdio() {
    return true;
  }

  onBegin(config: FullConfig, suite: Suite) {
    this.rootDir = config.rootDir;
    this.tests = suite.allTests();
    this.attempts.clear();
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const list = this.attempts.get(test.id) ?? [];
    list.push(result);
    this.attempts.set(test.id, list);
    const file = path.basename(test.location.file);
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

  async onEnd(_result: FullResult) {
    // 只在统一验收和 CI 核对既有旅程，保留开发时按文件或标题定向复跑。
    if (process.env.SHIGUANG_FULL_E2E !== "1") return;
    const issues: string[] = [];
    const checkedIds = new Set<string>();
    for (const journey of REQUIRED_JOURNEYS) {
      const matches = this.tests.filter((test) => {
        const relFile = path.relative(this.rootDir, test.location.file).split(path.sep).join("/");
        const suites = test.titlePath().slice(3, -1);
        return (
          relFile === journey.file &&
          suites.length === 1 &&
          suites[0] === journey.suite &&
          test.title === journey.title
        );
      });
      if (matches.length === 0) {
        issues.push(`missing:${journey.file}:${journey.title}`);
        continue;
      }
      if (matches.length > 1) {
        for (const item of matches) checkedIds.add(item.id);
        issues.push(`duplicate:${journey.file}:${journey.title}`);
        continue;
      }
      const match = matches[0];
      if (match) checkedIds.add(match.id);
      if (!match || !isGenuinePass(match, this.attempts.get(match.id) ?? [])) {
        issues.push(`unpassed:${journey.file}:${journey.title}`);
      }
    }
    for (const test of this.tests) {
      if (checkedIds.has(test.id)) continue;
      if (!isGenuinePass(test, this.attempts.get(test.id) ?? [])) {
        const relFile = path.relative(this.rootDir, test.location.file).split(path.sep).join("/");
        issues.push(`suite-unpassed:${relFile}:${test.title}`);
      }
    }
    if (issues.length > 0) {
      process.stderr.write(
        `浏览器必需旅程校验未通过（${issues.length} 项）：${issues.join(" | ")}\n`,
      );
      return { status: "failed" as const };
    }
  }
}
