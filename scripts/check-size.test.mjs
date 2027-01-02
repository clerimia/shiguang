import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyzeAstComplexity,
  classifyExclusion,
  classifyLineCount,
  countPhysicalLines,
  DEFAULT_WORKSPACES,
  EXIT_CODES,
  hasGeneratedHeaderMarker,
  RULES,
  scanRepository,
  SCHEMA_VERSION,
} from "./check-size.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(scriptsDir, "check-size.mjs");

function makeSyntheticLines(count, eol = "\n", trailingEol = true) {
  if (count === 0) return "";
  const lines = Array.from(
    { length: count },
    (_, idx) => `export const line_${idx + 1} = ${idx + 1};`,
  );
  return lines.join(eol) + (trailingEol ? eol : "");
}

function writeFixtureFile(rootDir, relPath, content) {
  const fullPath = path.join(rootDir, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

function createFixtureRoot(workspaces = DEFAULT_WORKSPACES) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "shiguang-check-size-"));
  for (const ws of workspaces) {
    fs.mkdirSync(path.join(rootDir, ...ws.split("/"), "src"), { recursive: true });
  }
  return rootDir;
}

function runCliSubprocess(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
  });
}

test("countPhysicalLines handles LF, CRLF, CR, empty, trailing newline, comments, and blank lines", () => {
  assert.equal(countPhysicalLines(""), 0);
  assert.equal(countPhysicalLines("\n"), 1);
  assert.equal(countPhysicalLines("\r\n"), 1);
  assert.equal(countPhysicalLines("\r"), 1);
  assert.equal(countPhysicalLines("const a = 1;"), 1);
  assert.equal(countPhysicalLines("const a = 1;\n"), 1);
  assert.equal(countPhysicalLines("const a = 1;\r\n"), 1);
  assert.equal(countPhysicalLines("const a = 1;\r"), 1);
  assert.equal(countPhysicalLines("a\nb"), 2);
  assert.equal(countPhysicalLines("a\nb\n"), 2);
  assert.equal(countPhysicalLines("a\r\nb\r\n"), 2);
  assert.equal(countPhysicalLines("a\rb\r"), 2);
  assert.equal(countPhysicalLines("a\n\nb\n"), 3);
  assert.equal(countPhysicalLines("a\r\n\r\n\r\nb\r\n"), 4);
  assert.equal(countPhysicalLines("a\n\n"), 2);
  assert.equal(
    countPhysicalLines("// comment\n\n/* block\n   comment */\nexport const x = 1;\n"),
    5,
  );
  assert.equal(countPhysicalLines("a\r\nb\rc\nd\n"), 4);
});

test("classifyLineCount maps exact boundary counts 600/601/800/801/1000/1001", () => {
  assert.equal(classifyLineCount(0).ruleId, RULES.SIZE_OK.ruleId);
  assert.equal(classifyLineCount(600).ruleId, RULES.SIZE_OK.ruleId);
  assert.equal(classifyLineCount(600).tier, "normal");
  assert.equal(classifyLineCount(600).level, "normal");

  assert.equal(classifyLineCount(601).ruleId, RULES.SIZE_WARN_601_800.ruleId);
  assert.equal(classifyLineCount(601).tier, "warn");
  assert.equal(classifyLineCount(601).level, "warn");
  assert.equal(classifyLineCount(800).ruleId, RULES.SIZE_WARN_601_800.ruleId);
  assert.equal(classifyLineCount(800).tier, "warn");

  assert.equal(classifyLineCount(801).ruleId, RULES.SIZE_BLOCK_NEW_801_1000.ruleId);
  assert.equal(classifyLineCount(801).tier, "block_new");
  assert.equal(classifyLineCount(801).level, "over_limit");
  assert.equal(classifyLineCount(1000).ruleId, RULES.SIZE_BLOCK_NEW_801_1000.ruleId);
  assert.equal(classifyLineCount(1000).tier, "block_new");

  assert.equal(classifyLineCount(1001).ruleId, RULES.SIZE_PRIORITY_GT_1000.ruleId);
  assert.equal(classifyLineCount(1001).tier, "priority_remediation");
  assert.equal(classifyLineCount(1001).level, "over_limit");
});

test("classifyExclusion separates every excluded category cleanly", () => {
  assert.equal(classifyExclusion("apps/web/src/pages/ChatPage.tsx", "apps/web"), null);
  assert.equal(classifyExclusion("apps/api/src/durable/user-hub.ts", "apps/api"), null);
  assert.equal(classifyExclusion("apps/machine/src/daemon.ts", "apps/machine"), null);
  assert.equal(classifyExclusion("packages/shared/src/contracts.ts", "packages/shared"), null);

  assert.equal(classifyExclusion("apps/web/src/test/setup.ts", "apps/web")?.category, "test");
  assert.equal(classifyExclusion("apps/api/test/moments.test.ts", "apps/api")?.category, "test");
  assert.equal(
    classifyExclusion("apps/web/src/components/Card.spec.tsx", "apps/web")?.category,
    "test",
  );
  assert.equal(classifyExclusion("apps/web/src/__tests__/helper.ts", "apps/web")?.category, "test");
  assert.equal(classifyExclusion("e2e/core-flows.spec.ts", null)?.category, "test");

  assert.equal(
    classifyExclusion("apps/api/src/generated/machine-bundle.ts", "apps/api")?.category,
    "generated",
  );
  assert.equal(
    classifyExclusion("apps/api/src/worker-configuration.d.ts", "apps/api")?.category,
    "generated",
  );
  assert.equal(
    classifyExclusion("apps/api/worker-configuration.d.ts", "apps/api")?.category,
    "generated",
  );
  assert.equal(
    classifyExclusion("apps/api/src/generated/types.d.ts", "apps/api")?.category,
    "generated",
  );
  assert.equal(classifyExclusion("apps/web/vite.config.ts", "apps/web")?.category, "config");
  assert.equal(classifyExclusion("apps/api/vitest.config.ts", "apps/api")?.category, "config");
  assert.equal(classifyExclusion("playwright.config.ts", null)?.category, "config");
  assert.equal(classifyExclusion("apps/machine/go/main.go", "apps/machine")?.category, "go");
  // Hand-written declarations inside src/ are NOT automatically excluded.
  assert.equal(classifyExclusion("apps/web/src/vite-env.d.ts", "apps/web"), null);
  assert.equal(classifyExclusion("apps/web/src/manual.d.ts", "apps/web"), null);
  assert.equal(
    classifyExclusion("apps/web/src/styles.css", "apps/web")?.category,
    "non_target_language",
  );
  assert.equal(
    classifyExclusion("apps/api/poc/experiment.ts", "apps/api")?.category,
    "outside_src",
  );
  assert.equal(classifyExclusion("apps/web/dist/index.js", "apps/web")?.category, "build_or_deps");
});

test("hasGeneratedHeaderMarker detects leading comment trivia before the first code token only", () => {
  assert.equal(
    hasGeneratedHeaderMarker("// AUTO-GENERATED by build-bundle.mjs\nexport const x = 1;\n"),
    true,
  );
  assert.equal(
    hasGeneratedHeaderMarker(
      "/* eslint-disable */\n// Generated by Wrangler by running `wrangler types`\ninterface Env {}\n",
    ),
    true,
  );
  assert.equal(
    hasGeneratedHeaderMarker(
      "/*\n * @generated\n * Do not edit manually\n */\ndeclare module 'x' {}\n",
    ),
    true,
  );
  assert.equal(
    hasGeneratedHeaderMarker("/* eslint-disable */ /* @generated */\nexport type A = 1;\n"),
    true,
  );
  assert.equal(hasGeneratedHeaderMarker("\uFEFF/* @generated */\ndeclare module 'x' {}\n"), true);
  assert.equal(
    hasGeneratedHeaderMarker("#!/usr/bin/env node\n// @generated\nexport const x = 1;\n"),
    true,
  );
  assert.equal(
    hasGeneratedHeaderMarker("// Hand-written ambient declarations\ndeclare module 'x' {}\n"),
    false,
  );
  assert.equal(
    hasGeneratedHeaderMarker(
      "export interface Foo {\n  bar: string;\n}\n// AUTO-GENERATED later\n",
    ),
    false,
  );
  // Block comment closing on the same line as code must stop scanning immediately.
  assert.equal(
    hasGeneratedHeaderMarker("/* header */ export interface Foo {}\n// @generated\n"),
    false,
  );
  assert.equal(
    hasGeneratedHeaderMarker("/* header */export interface Foo {}\n/* auto-generated */\n"),
    false,
  );
  assert.equal(
    hasGeneratedHeaderMarker("/*\n * header\n */ declare const x: number;\n// @generated\n"),
    false,
  );
  // Same-line trailing comments after code on line 1 must not be treated as header.
  assert.equal(hasGeneratedHeaderMarker("export type A = 1; // @generated\n"), false);
  assert.equal(hasGeneratedHeaderMarker("export const a = 1; /* @generated */\n"), false);
  assert.equal(
    hasGeneratedHeaderMarker("#!/usr/bin/env node\nexport const a = 1;\n// @generated\n"),
    false,
  );
  // Body prose / JSDoc containing generated phrases after real code must not match.
  assert.equal(
    hasGeneratedHeaderMarker(
      "export interface Foo {\n  /**\n   * @generated\n   * Auto-generated by schema tool\n   */\n  bar: string;\n}\n",
    ),
    false,
  );
  assert.equal(
    hasGeneratedHeaderMarker(
      `${"\n".repeat(15)}// AUTO-GENERATED past header window\ndeclare module 'x' {}\n`,
    ),
    false,
  );
});

test("scanRepository enforces exact line counts, boundaries, and exclusion categories on synthetic fixtures", () => {
  const rootDir = createFixtureRoot();
  try {
    writeFixtureFile(rootDir, "apps/web/src/b600.ts", makeSyntheticLines(600, "\n", true));
    writeFixtureFile(rootDir, "apps/web/src/b601.ts", makeSyntheticLines(601, "\r\n", true));
    writeFixtureFile(rootDir, "apps/api/src/b800.ts", makeSyntheticLines(800, "\r", false));
    writeFixtureFile(rootDir, "apps/api/src/b801.ts", makeSyntheticLines(801, "\n", false));
    writeFixtureFile(rootDir, "apps/machine/src/b1000.ts", makeSyntheticLines(1000, "\n", true));
    writeFixtureFile(
      rootDir,
      "packages/shared/src/b1001.ts",
      makeSyntheticLines(1001, "\r\n", true),
    );
    writeFixtureFile(rootDir, "apps/web/src/empty.ts", "");

    // Excluded files across every category (including huge files that must NOT affect production budget)
    writeFixtureFile(rootDir, "apps/api/src/generated/bundle.ts", makeSyntheticLines(1500));
    writeFixtureFile(rootDir, "apps/web/src/test/setup.ts", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "apps/web/src/foo.test.tsx", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "apps/web/src/foo.spec.ts", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "e2e/smoke.spec.ts", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "apps/web/vite.config.ts", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "playwright.config.ts", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "apps/machine/go/daemon.go", "package main\n");
    writeFixtureFile(rootDir, "apps/web/src/env.d.ts", '/// <reference types="vite/client" />\n');
    writeFixtureFile(rootDir, "apps/web/src/styles.css", "body {}\n");
    writeFixtureFile(rootDir, "apps/api/poc/demo.ts", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "apps/web/node_modules/pkg/index.ts", makeSyntheticLines(1200));
    writeFixtureFile(rootDir, "apps/web/dist/app.ts", makeSyntheticLines(1200));

    const checkReport = scanRepository({ rootDir, mode: "check" });
    assert.equal(checkReport.schemaVersion, SCHEMA_VERSION);
    assert.equal(checkReport.status, "over_limit");
    assert.equal(checkReport.exitCode, EXIT_CODES.OVER_LIMIT);
    assert.equal(checkReport.summary.totalFiles, 8);
    assert.equal(checkReport.summary.byTier.normal, 3); // empty + 600 + 1-line env.d.ts
    assert.equal(checkReport.summary.byTier.warn, 2); // 601 + 800
    assert.equal(checkReport.summary.byTier.block_new, 2); // 801 + 1000
    assert.equal(checkReport.summary.byTier.priority_remediation, 1); // 1001
    assert.equal(checkReport.summary.errorCount, 0);

    const byPath = new Map(checkReport.files.map((f) => [f.path, f]));
    assert.equal(byPath.get("apps/web/src/empty.ts")?.lines, 0);
    assert.equal(byPath.get("apps/web/src/env.d.ts")?.lines, 1);
    assert.equal(byPath.get("apps/web/src/env.d.ts")?.ruleId, "SIZE_OK");
    assert.equal(byPath.get("apps/web/src/b600.ts")?.ruleId, "SIZE_OK");
    assert.equal(byPath.get("apps/web/src/b601.ts")?.ruleId, "SIZE_WARN_601_800");
    assert.equal(byPath.get("apps/api/src/b800.ts")?.ruleId, "SIZE_WARN_601_800");
    assert.equal(byPath.get("apps/api/src/b801.ts")?.ruleId, "SIZE_BLOCK_NEW_801_1000");
    assert.equal(byPath.get("apps/machine/src/b1000.ts")?.ruleId, "SIZE_BLOCK_NEW_801_1000");
    assert.equal(byPath.get("packages/shared/src/b1001.ts")?.ruleId, "SIZE_PRIORITY_GT_1000");

    assert.equal(checkReport.summary.exclusionsByCategory.generated, 1);
    assert.equal(checkReport.summary.exclusionsByCategory.test, 4);
    assert.equal(checkReport.summary.exclusionsByCategory.config, 2);
    assert.equal(checkReport.summary.exclusionsByCategory.go, 1);
    assert.equal(checkReport.summary.exclusionsByCategory.non_target_language, 1);
    assert.equal(checkReport.summary.exclusionsByCategory.outside_src, 1);
    assert.equal(checkReport.summary.exclusionsByCategory.build_or_deps, 2);

    const genExcl = checkReport.exclusions.find(
      (e) => e.path === "apps/api/src/generated/bundle.ts",
    );
    assert.equal(genExcl?.lines, 1500);

    // Report mode still reports status="over_limit" while exiting 0 for baseline-free inventory inspection.
    const reportMode = scanRepository({ rootDir, mode: "report" });
    assert.equal(reportMode.status, "over_limit");
    assert.equal(reportMode.exitCode, EXIT_CODES.OK);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("analyzeAstComplexity accurately counts functions, components, hooks, params, and nesting without blocking", () => {
  const sampleTsx = [
    "import React, { memo } from 'react';",
    "export function useCustomDraft(initial: string, flag: boolean) {",
    "  if (flag) {",
    "    return initial.trim();",
    "  }",
    "  return initial;",
    "}",
    "export function SampleCard(props: { title: string }) {",
    "  return <div>{props.title}</div>;",
    "}",
    "export const MemoBadge = memo((props: { label: string }) => <span>{props.label}</span>);",
    "export function deepAndWide(",
    "  this: { id: string },",
    "  a: number,",
    "  b: number,",
    "  c: number,",
    "  d: number,",
    "  e: number,",
    "  f: number,",
    ") {",
    "  if (a > 0) {",
    "    for (let i = 0; i < b; i++) {",
    "      if (c > 0) {",
    "        try {",
    "          if (d > 0) {",
    "            while (e > 0) {",
    "              return f + i;",
    "            }",
    "          } else if (d < 0) {",
    "            return -1;",
    "          }",
    "        } catch {",
    "          return 0;",
    "        }",
    "      }",
    "    }",
    "  }",
    "  return (() => {",
    "    if (a < 0) {",
    "      return 1;",
    "    }",
    "    return 2;",
    "  })();",
    "}",
    "",
  ].join("\n");

  const analysis = analyzeAstComplexity("apps/web/src/sample.tsx", sampleTsx, "apps/web");
  assert.equal(analysis.parseErrors.length, 0);
  assert.equal(analysis.metrics.functionCount, 5);
  assert.equal(analysis.metrics.componentCount, 2); // SampleCard + MemoBadge
  assert.equal(analysis.metrics.hookCount, 1); // useCustomDraft

  const deepFn = analysis.records.find((r) => r.name === "deepAndWide");
  assert.ok(deepFn);
  assert.equal(deepFn.paramCount, 6); // excludes explicit `this` parameter
  assert.equal(deepFn.maxNestingDepth, 6); // if -> for -> if -> try -> if -> while (else-if & inner arrow excluded)

  const innerArrow = analysis.records.find((r) => r.name === "<anonymous>");
  assert.ok(innerArrow);
  assert.equal(innerArrow.maxNestingDepth, 1);

  // Even extreme complexity never causes check mode to fail for small files.
  const rootDir = createFixtureRoot(["apps/web"]);
  try {
    writeFixtureFile(rootDir, "apps/web/src/sample.tsx", sampleTsx);
    const report = scanRepository({ rootDir, workspaces: ["apps/web"], mode: "check" });
    assert.equal(report.complexity.mode, "report_only");
    assert.equal(report.complexity.hardBlocking, false);
    assert.equal(report.status, "pass");
    assert.equal(report.exitCode, EXIT_CODES.OK);
    assert.equal(report.complexity.parameters.ge6, 1);
    assert.equal(report.complexity.nesting.ge6, 1);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("CLI exit codes distinguish normal, warn-only, over-limit, parse error, and scan error", () => {
  const rootDir = createFixtureRoot(["apps/web"]);
  try {
    // 1. Normal (<=600) -> status=pass, exit 0
    writeFixtureFile(rootDir, "apps/web/src/ok.ts", makeSyntheticLines(100));
    const passCli = runCliSubprocess([
      "--root",
      rootDir,
      "--workspaces",
      "apps/web",
      "--format",
      "json",
    ]);
    assert.equal(passCli.status, EXIT_CODES.OK, passCli.stderr);
    const passJson = JSON.parse(passCli.stdout);
    assert.equal(passJson.status, "pass");
    assert.equal(passJson.exitCode, EXIT_CODES.OK);

    // 2. Warn-only (601-800) -> status=warn, exit 0
    writeFixtureFile(rootDir, "apps/web/src/warn.ts", makeSyntheticLines(650));
    const warnCli = runCliSubprocess([
      "--root",
      rootDir,
      "--workspaces",
      "apps/web",
      "--format",
      "json",
    ]);
    assert.equal(warnCli.status, EXIT_CODES.OK, warnCli.stderr);
    const warnJson = JSON.parse(warnCli.stdout);
    assert.equal(warnJson.status, "warn");
    assert.equal(warnJson.exitCode, EXIT_CODES.OK);

    // 3. Over-limit (>800) -> check mode exit 1, report mode exit 0
    writeFixtureFile(rootDir, "apps/web/src/big.ts", makeSyntheticLines(850));
    const overCli = runCliSubprocess([
      "--root",
      rootDir,
      "--workspaces",
      "apps/web",
      "--format",
      "json",
    ]);
    assert.equal(overCli.status, EXIT_CODES.OVER_LIMIT);
    const overJson = JSON.parse(overCli.stdout);
    assert.equal(overJson.status, "over_limit");
    assert.equal(overJson.exitCode, EXIT_CODES.OVER_LIMIT);

    const reportCli = runCliSubprocess([
      "--root",
      rootDir,
      "--workspaces",
      "apps/web",
      "--mode",
      "report",
      "--format",
      "json",
    ]);
    assert.equal(reportCli.status, EXIT_CODES.OK);
    const reportJson = JSON.parse(reportCli.stdout);
    assert.equal(reportJson.status, "over_limit");
    assert.equal(reportJson.exitCode, EXIT_CODES.OK);

    // 4. Parse error -> exit 2 in BOTH check and report modes (never pass!)
    writeFixtureFile(rootDir, "apps/web/src/broken.ts", "export function oops( { const x = ;\n");
    for (const mode of ["check", "report"]) {
      const parseCli = runCliSubprocess([
        "--root",
        rootDir,
        "--workspaces",
        "apps/web",
        "--mode",
        mode,
        "--format",
        "json",
      ]);
      assert.equal(parseCli.status, EXIT_CODES.ERROR, `expected exit 2 in mode=${mode}`);
      const parseJson = JSON.parse(parseCli.stdout);
      assert.equal(parseJson.status, "error");
      assert.equal(parseJson.exitCode, EXIT_CODES.ERROR);
      assert.ok(parseJson.errors.some((e) => e.code === "PARSE_ERROR"));
    }

    // 5. Missing workspace / src -> exit 2 in report mode too
    const missingWsCli = runCliSubprocess([
      "--root",
      rootDir,
      "--workspaces",
      "apps/does-not-exist",
      "--mode",
      "report",
      "--format",
      "json",
    ]);
    assert.equal(missingWsCli.status, EXIT_CODES.ERROR);
    const missingWsJson = JSON.parse(missingWsCli.stdout);
    assert.equal(missingWsJson.status, "error");
    assert.ok(missingWsJson.errors.some((e) => e.code === "MISSING_WORKSPACE"));

    // 6. Invalid CLI flag -> exit 2
    const badArgCli = runCliSubprocess(["--format", "json", "--mode", "bogus"]);
    assert.equal(badArgCli.status, EXIT_CODES.ERROR);
    const badArgJson = JSON.parse(badArgCli.stdout);
    assert.equal(badArgJson.status, "error");
    assert.ok(badArgJson.errors.some((e) => e.code === "CLI_ERROR"));
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("missing src directory fails closed with MISSING_SRC error", () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "shiguang-check-size-nosrc-"));
  try {
    fs.mkdirSync(path.join(rootDir, "apps", "web"), { recursive: true });
    const report = scanRepository({ rootDir, workspaces: ["apps/web"], mode: "report" });
    assert.equal(report.status, "error");
    assert.equal(report.exitCode, EXIT_CODES.ERROR);
    assert.ok(report.errors.some((e) => e.code === "MISSING_SRC"));
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("CLI fails closed with exit code 2 when --root is a regular file or non-existent in both modes", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shiguang-check-size-badroot-"));
  try {
    const regularFile = path.join(tempDir, "not-a-dir.txt");
    fs.writeFileSync(regularFile, "hello\n", "utf8");
    const missingPath = path.join(tempDir, "does-not-exist");

    for (const [label, targetRoot] of [
      ["regular file", regularFile],
      ["non-existent path", missingPath],
    ]) {
      for (const mode of ["check", "report"]) {
        const res = runCliSubprocess(["--root", targetRoot, "--mode", mode, "--format", "json"]);
        assert.equal(res.status, EXIT_CODES.ERROR, `expected exit 2 for ${label} in mode=${mode}`);
        const json = JSON.parse(res.stdout);
        assert.equal(json.status, "error");
        assert.equal(json.exitCode, EXIT_CODES.ERROR);
        assert.ok(json.summary.errorCount >= 1);
        assert.ok(json.errors.some((e) => e.code === "SCAN_ERROR" && e.path === "."));
      }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("hand-written production .d.ts files are graded while generated declarations are excluded", () => {
  const rootDir = createFixtureRoot(["apps/api"]);
  try {
    // Generated declarations (all >1000L): must be excluded under category="generated" and pass.
    writeFixtureFile(
      rootDir,
      "apps/api/src/worker-configuration.d.ts",
      Array.from({ length: 1005 }, (_, i) => `declare const gen_cfg_${i}: string;`).join("\n") +
        "\n",
    );
    writeFixtureFile(
      rootDir,
      "apps/api/src/generated/api-types.d.ts",
      Array.from({ length: 1005 }, (_, i) => `declare const gen_dir_${i}: string;`).join("\n") +
        "\n",
    );
    writeFixtureFile(
      rootDir,
      "apps/api/src/openapi.d.ts",
      [
        "/* eslint-disable */",
        "// AUTO-GENERATED by openapi-typescript",
        ...Array.from({ length: 1003 }, (_, i) => `declare const gen_hdr_${i}: string;`),
      ].join("\n") + "\n",
    );

    // Generated declarations alone must pass cleanly.
    const generatedOnlyReport = scanRepository({
      rootDir,
      workspaces: ["apps/api"],
      mode: "check",
    });
    assert.equal(generatedOnlyReport.status, "pass");
    assert.equal(generatedOnlyReport.exitCode, EXIT_CODES.OK);
    assert.equal(generatedOnlyReport.summary.totalFiles, 0);
    assert.equal(generatedOnlyReport.summary.exclusionsByCategory.generated, 3);
    for (const excl of generatedOnlyReport.exclusions) {
      assert.equal(excl.category, "generated");
      assert.equal(excl.lines, 1005);
    }

    // Add 1,001-line hand-written production .d.ts files (including block-comment same-line code,
    // trailing comment on line 1, and body JSDoc/prose decoys) -> all must fail check!
    writeFixtureFile(
      rootDir,
      "apps/api/src/manual.d.ts",
      [
        "// Hand-written ambient declarations",
        ...Array.from({ length: 1000 }, (_, i) => `declare const manual_${i}: string;`),
      ].join("\n") + "\n",
    );
    writeFixtureFile(
      rootDir,
      "apps/api/src/decoy.d.ts",
      [
        "declare const first_line: string;",
        "// AUTO-GENERATED mid-file comment must not suppress grading",
        ...Array.from({ length: 999 }, (_, i) => `declare const decoy_${i}: string;`),
      ].join("\n") + "\n",
    );
    writeFixtureFile(
      rootDir,
      "apps/api/src/same-line-block.d.ts",
      [
        "/* header */ export interface SameLineBlock { id: string; }",
        "// @generated",
        ...Array.from({ length: 999 }, (_, i) => `declare const same_line_block_${i}: string;`),
      ].join("\n") + "\n",
    );
    writeFixtureFile(
      rootDir,
      "apps/api/src/multiline-block-code.d.ts",
      [
        "/*",
        " * manual header",
        " */ declare const after_block: number;",
        "// auto-generated",
        ...Array.from({ length: 997 }, (_, i) => `declare const ml_block_${i}: string;`),
      ].join("\n") + "\n",
    );
    writeFixtureFile(
      rootDir,
      "apps/api/src/trailing-line1.d.ts",
      [
        "export type TrailingLineOne = 1; // @generated",
        ...Array.from({ length: 1000 }, (_, i) => `declare const trailing_${i}: string;`),
      ].join("\n") + "\n",
    );
    writeFixtureFile(
      rootDir,
      "apps/api/src/body-jsdoc.d.ts",
      [
        "export interface BodyJsdocHost {",
        "  /**",
        "   * @generated",
        "   * Auto-generated by docs generator",
        "   */",
        "  field: string;",
        "}",
        ...Array.from({ length: 994 }, (_, i) => `declare const body_jsdoc_${i}: string;`),
      ].join("\n") + "\n",
    );

    const mixedReport = scanRepository({ rootDir, workspaces: ["apps/api"], mode: "check" });
    assert.equal(mixedReport.status, "over_limit");
    assert.equal(mixedReport.exitCode, EXIT_CODES.OVER_LIMIT);
    assert.equal(mixedReport.summary.errorCount, 0);
    assert.equal(mixedReport.summary.totalFiles, 6);
    assert.equal(mixedReport.summary.byTier.priority_remediation, 6);
    assert.equal(mixedReport.summary.exclusionsByCategory.generated, 3);

    const byPath = new Map(mixedReport.files.map((f) => [f.path, f]));
    for (const relPath of [
      "apps/api/src/manual.d.ts",
      "apps/api/src/decoy.d.ts",
      "apps/api/src/same-line-block.d.ts",
      "apps/api/src/multiline-block-code.d.ts",
      "apps/api/src/trailing-line1.d.ts",
      "apps/api/src/body-jsdoc.d.ts",
    ]) {
      assert.equal(byPath.get(relPath)?.lines, 1001, `${relPath} line count`);
      assert.equal(byPath.get(relPath)?.ruleId, "SIZE_PRIORITY_GT_1000", `${relPath} ruleId`);
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("read error on excluded TS/TSX file is observable and fails closed with exit code 2", (t) => {
  const rootDir = createFixtureRoot(["apps/web"]);
  try {
    writeFixtureFile(rootDir, "apps/web/src/ok.ts", makeSyntheticLines(10));
    const excludedPath = writeFixtureFile(
      rootDir,
      "apps/web/src/test/unreadable.test.ts",
      makeSyntheticLines(20),
    );
    const originalReadFileSync = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (filePath, encoding) => {
      if (path.resolve(String(filePath)) === path.resolve(excludedPath)) {
        const err = new Error("EACCES: permission denied");
        err.code = "EACCES";
        throw err;
      }
      return originalReadFileSync(filePath, encoding);
    });

    for (const mode of ["check", "report"]) {
      const report = scanRepository({ rootDir, workspaces: ["apps/web"], mode });
      assert.equal(report.status, "error", `expected status=error in mode=${mode}`);
      assert.equal(report.exitCode, EXIT_CODES.ERROR, `expected exit 2 in mode=${mode}`);
      assert.ok(
        report.errors.some(
          (e) =>
            e.code === "READ_ERROR" &&
            e.path === "apps/web/src/test/unreadable.test.ts" &&
            e.message.includes("Failed to read excluded file"),
        ),
      );
      const excl = report.exclusions.find((e) => e.path === "apps/web/src/test/unreadable.test.ts");
      assert.ok(excl);
      assert.equal(excl.lines, null);
      assert.ok(typeof excl.readError === "string" && excl.readError.includes("EACCES"));
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
