import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { scanRepository as scanDeps } from "./check-deps.mjs";
import { scanRepository as scanSize } from "./check-size.mjs";
import { collect } from "./baseline/reports.mjs";
import { evaluateGate, REQUIRED_CI_JOBS } from "./ci-gate.mjs";

test("架构作业允许存量，跨档、越层、擅改登记和缺可信提交逐项传至汇总门禁", (t) => {
  const repo = project(t, [item(block, page)]);
  const command = fileURLToPath(new URL("./check-architecture.mjs", import.meta.url));
  function verify(pass, match, base = repo.base) {
    const child = spawnSync(process.execPath, [command, "--base", base], {
      cwd: repo.root,
      encoding: "utf8",
    });
    const log = child.stdout + child.stderr;
    assert.match(log, match);
    assert.doesNotMatch(log, /private-sentinel/);
    const needs = Object.fromEntries(REQUIRED_CI_JOBS.map((id) => [id, { result: "success" }]));
    needs.architecture = { result: child.status === 0 ? "success" : "failure" };
    assert.equal(evaluateGate({ needs }).ok, pass, log);
  }
  repo.put(page, "//\n".repeat(1000));
  verify(true, /保留 1/);
  repo.put(page, "//\n".repeat(1001));
  verify(false, /SIZE_PRIORITY_GT_1000.*MomentPage.tsx/);
  repo.put(page, "//\n".repeat(1000));
  repo.put("apps/web/src/lib/invalid.ts", 'import "../pages/MomentPage";');
  verify(false, /WEB_TO_PAGE.*invalid.ts.*MomentPage.tsx/);
  repo.put("apps/web/src/lib/invalid.ts", "export {};");
  repo.register([{ ...item(block, page), reason: "private-sentinel" }]);
  verify(false, /登记/);
  verify(false, /可信提交/, "0".repeat(40));
});

function extractCiCompatScript() {
  const workflowPath = new URL("../.github/workflows/ci.yml", import.meta.url);
  const yaml = fs.readFileSync(workflowPath, "utf8");
  const match = yaml.match(/^\s*# 首次从 P2-04 升级时[^\n]*\n(\s*)node -e '\n([\s\S]*?)\n\1'/m);
  assert.ok(match, "ci.yml 缺少 P2-04 兼容校验脚本或未正确闭合");
  return match[2];
}

function stageTrustedScripts(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trusted-arch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scriptsRoot = fileURLToPath(new URL(".", import.meta.url));
  const dest = path.join(root, "scripts");
  fs.mkdirSync(path.join(dest, "baseline"), { recursive: true });
  fs.mkdirSync(path.join(dest, "deps"), { recursive: true });
  for (const name of ["check-architecture.mjs", "check-size.mjs"]) {
    fs.copyFileSync(path.join(scriptsRoot, name), path.join(dest, name));
  }
  for (const sub of ["baseline", "deps"]) {
    for (const file of fs.readdirSync(path.join(scriptsRoot, sub))) {
      if (file.endsWith(".mjs") && !file.endsWith(".test.mjs")) {
        fs.copyFileSync(path.join(scriptsRoot, sub, file), path.join(dest, sub, file));
      }
    }
  }
  fs.symlinkSync(
    path.resolve(scriptsRoot, "../node_modules"),
    path.join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  return dest;
}

test("架构作业与 P2-04 兼容路径一致拦截不完整报告、退出码不符、异常日志泄露和重复参数", (t) => {
  const repo = project(t, [item(block, page)]);
  repo.put(page, "//\n".repeat(1000));
  const validReport = repo.check();
  assert.equal(validReport.exitCode, 0);

  const trustedScripts = stageTrustedScripts(t);
  const archEntry = path.join(trustedScripts, "check-architecture.mjs");
  const compatCode = extractCiCompatScript();
  const compatRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ci-compat-"));
  t.after(() => fs.rmSync(compatRoot, { recursive: true, force: true }));
  const compatCandidate = path.join(compatRoot, "candidate");
  const compatTrusted = path.join(compatRoot, "trusted", "scripts");
  fs.mkdirSync(compatCandidate, { recursive: true });
  fs.mkdirSync(compatTrusted, { recursive: true });

  function runBoth(
    scriptBody,
    { phase, expectedStatus, expectSanitized = true, e2eDir = false } = {},
  ) {
    fs.writeFileSync(path.join(trustedScripts, "check-baseline.mjs"), scriptBody);
    fs.writeFileSync(path.join(compatTrusted, "check-baseline.mjs"), scriptBody);
    const e2ePath = path.join(compatCandidate, "e2e");
    if (e2eDir) fs.mkdirSync(e2ePath, { recursive: true });
    else fs.rmSync(e2ePath, { recursive: true, force: true });
    const repoE2ePath = path.join(repo.root, "e2e");
    if (e2eDir) fs.mkdirSync(repoE2ePath, { recursive: true });
    else fs.rmSync(repoE2ePath, { recursive: true, force: true });

    const archArgs = [archEntry, "--base", repo.base];
    if (phase !== undefined) archArgs.push("--phase", phase);
    const arch = spawnSync(process.execPath, archArgs, { cwd: repo.root, encoding: "utf8" });
    const compatEnv = { ...process.env, BASE: repo.base };
    if (phase !== undefined) compatEnv.PHASE = phase;
    else delete compatEnv.PHASE;
    const compat = spawnSync(process.execPath, ["-e", compatCode], {
      cwd: compatCandidate,
      encoding: "utf8",
      env: compatEnv,
    });
    if (expectedStatus !== undefined) {
      assert.equal(arch.status, expectedStatus, `arch: ${arch.stdout}${arch.stderr}`);
      assert.equal(compat.status, expectedStatus, `compat: ${compat.stdout}${compat.stderr}`);
    }
    if (expectSanitized) {
      assert.doesNotMatch(arch.stdout + arch.stderr, /private-sentinel/);
      assert.doesNotMatch(compat.stdout + compat.stderr, /private-sentinel/);
    }
    return { arch, compat };
  }

  // 合法存量（带 AST complexity）在两条路径都通过
  const ok = runBoth(`console.log(JSON.stringify(${JSON.stringify(validReport)}));`, {
    expectedStatus: 0,
  });
  assert.match(ok.arch.stdout, /保留 1/);
  assert.match(ok.compat.stdout, /Retained 1/);

  // 有效报告允许 AST 热点空字符串方法名及未解析私有导入目标
  const emptyNameHotspot = {
    ...validReport,
    complexity: {
      ...validReport.complexity,
      hotspots: {
        ...validReport.complexity.hotspots,
        longestFunctions: [
          {
            path: page,
            workspace: "apps/web",
            name: "",
            startLine: 1,
            endLine: 3,
            lines: 3,
            paramCount: 0,
            maxNestingDepth: 0,
            isComponent: false,
            isHook: false,
          },
        ],
      },
    },
  };
  runBoth(`console.log(JSON.stringify(${JSON.stringify(emptyNameHotspot)}));`, {
    expectedStatus: 0,
  });

  const unresolvedPrivate = {
    ...validReport,
    added: [
      {
        ruleId: "PACKAGE_PRIVATE",
        object: {
          source: "apps/web/src/lib/a.ts",
          target: "@shiguang/shared/foo?raw",
          scope: "production",
          kind: "runtime",
          syntax: "import",
        },
        line: 1,
        column: 1,
        suggestion: "改用目标包 exports 声明的公开入口，禁止跨包直引源码。",
      },
    ],
    exitCode: 1,
  };
  runBoth(
    `console.log(JSON.stringify(${JSON.stringify(unresolvedPrivate)})); process.exitCode = 1;`,
    { expectedStatus: 1 },
  );

  // 有效违规报告（含 errors 字段）退出 1 且不泄露原始错误信息
  const withErrors = { ...validReport, errors: ["private-sentinel"], exitCode: 1 };
  const errRun = runBoth(
    `console.log(JSON.stringify(${JSON.stringify(withErrors)})); process.exitCode = 1;`,
    { expectedStatus: 1 },
  );
  assert.match(errRun.arch.stdout, /登记不一致/);
  assert.match(errRun.compat.stdout, /Registry mismatch/);

  // 各种不完整或损坏报告均须退出 2（两条路径行为一致）
  const corruptReports = [
    { source: undefined },
    { workspaces: [] },
    { workspaces: validReport.workspaces.slice(1) },
    { workspaces: validReport.workspaces.map(({ dir, production }) => ({ dir, production })) },
    { workspaces: [...validReport.workspaces, { dir: "bogus", production: 1, test: 0 }] },
    { complexity: {} },
    { complexity: { ...validReport.complexity, hardBlocking: true } },
    { complexity: { ...validReport.complexity, functions: { bogus: 1 } } },
    {
      complexity: {
        ...validReport.complexity,
        functions: { total: 1, gt100: 2, gt150: 0, gt200: 0, gt300: 0 },
      },
    },
    { complexity: { ...validReport.complexity, hotspots: [] } },
    {
      complexity: {
        ...validReport.complexity,
        hotspots: {
          ...validReport.complexity.hotspots,
          longestFunctions: [{ path: "bad" }],
        },
      },
    },
    { retained: [{}] },
    {
      // 禁止将跨档恶化伪装成存量 retained
      retained: [
        {
          ruleId: priority,
          object: page,
          lines: 1001,
          suggestion: "重点治理：原则上禁止新增，须按所属领域排期拆分或登记有期限例外",
          previous: block,
        },
      ],
    },
    {
      // 禁止跨规则族伪造 retained.previous
      retained: [
        {
          ruleId: "WEB_TO_PAGE",
          object: edge("apps/web/src/lib/a.ts", page),
          line: 1,
          column: 1,
          suggestion: "由页面组装，通用逻辑下沉到 lib 或领域 model。",
          previous: block,
        },
      ],
    },
    {
      // 禁止将降档记录伪装成 worsened
      worsened: [
        {
          ruleId: block,
          object: page,
          lines: 801,
          suggestion: "默认拦截新增违规；存量文件仅允许维持或收缩，不得跨档恶化",
          previous: priority,
        },
      ],
      exitCode: 1,
      __childStatus: 1,
    },
    {
      // retiredExceptions 非空但缺少 --phase 须拒绝
      retiredExceptions: [{ ...approval }],
    },
    { removed: [{}] },
    { added: [{}] },
    { worsened: [{}] },
    { exceptions: [{}] },
    { retiredExceptions: [{}] },
    { warnings: [{}] },
    { typeCycles: [{}] },
    { limitations: [{}] },
    { errors: [""] },
    { errors: ["private-sentinel"], exitCode: 0 },
    { exitCode: 2, __childStatus: 2 },
    {
      retained: [{ ...validReport.retained[0], suggestion: "private-sentinel" }],
    },
    { exitCode: 1 }, // 报告 exitCode=1 但子进程退出 0
    { added: [], worsened: [], errors: [], exitCode: 0, __childStatus: 1 },
    {
      warnings: [
        {
          ruleId: "SIZE_WARN_601_800",
          object: page,
          lines: 999,
          suggestion: "提醒：修改该文件时评估按职责拆分的时机",
        },
      ],
    },
  ];
  for (const delta of corruptReports) {
    const { __childStatus, ...fields } = delta;
    const body = `console.log(JSON.stringify(${JSON.stringify({ ...validReport, ...fields })}));${
      __childStatus !== undefined ? ` process.exitCode = ${__childStatus};` : ""
    }`;
    runBoth(body, { expectedStatus: 2 });
  }

  // 存在 e2e 目录时，报告缺失 e2e 行也必须退出 2
  runBoth(`console.log(JSON.stringify(${JSON.stringify(validReport)}));`, {
    expectedStatus: 2,
    e2eDir: true,
  });

  // 损坏 JSON 与异常退出均不得回显合成标记（stdout/stderr 双重核对）
  for (const raw of [
    "{private-sentinel",
    "not-json private-sentinel",
    "\uFEFFprivate-sentinel",
    "",
  ]) {
    runBoth(
      `process.stdout.write(${JSON.stringify(raw)}); process.stderr.write("private-sentinel");`,
      {
        expectedStatus: 2,
      },
    );
  }

  // 拒绝重复 --base 与重复 --phase，且不回显合成值
  const dupBase = spawnSync(
    process.execPath,
    [archEntry, "--base", "0".repeat(40), "--base", repo.base],
    { cwd: repo.root, encoding: "utf8" },
  );
  assert.equal(dupBase.status, 2);
  assert.doesNotMatch(dupBase.stdout + dupBase.stderr, /00000000/);
  const dupPhase = spawnSync(
    process.execPath,
    [archEntry, "--base", repo.base, "--phase", "P2-06", "--phase", "P3-01"],
    { cwd: repo.root, encoding: "utf8" },
  );
  assert.equal(dupPhase.status, 2);
  assert.doesNotMatch(dupPhase.stdout + dupPhase.stderr, /P2-06|P3-01/);
});

test("架构作业允许存量并支持单次 --phase", (t) => {
  const repo = project(t, [], [approval]);
  repo.put(page, "//\n".repeat(801));
  const command = fileURLToPath(new URL("./check-architecture.mjs", import.meta.url));
  const single = spawnSync(process.execPath, [command, "--base", repo.base, "--phase", "P3-02"], {
    cwd: repo.root,
    encoding: "utf8",
  });
  assert.equal(single.status, 0, single.stdout + single.stderr);
  assert.match(single.stdout, /保留 0/);
});

test("检查器失败或结构化报告缺项，拒绝当作空集", (t) => {
  const repo = project(t);
  repo.put("apps/api/src/broken.ts", 'import "./missing";');
  const failed = repo.check();
  assert.equal(failed.exitCode, 2);
  assert.match(failed.errors.join(), /missing/);
  repo.put("apps/api/src/broken.ts", 'import "./broken";');
  const size = scanSize({ rootDir: repo.root, mode: "report" });
  const deps = scanDeps({ root: repo.root, mode: "report" });
  const read = (s, d) => collect(s, d, repo.root);
  assert.equal(read(size, deps).findings.length, 1);
  assert.throws(() =>
    read(size, { ...deps, status: "clean", edges: [], runtimeCycles: [], allGroups: [] }),
  );
  assert.throws(() =>
    read(size, {
      ...deps,
      workspaces: deps.workspaces.map(({ dir, production }) => ({ dir, production })),
    }),
  );
  for (const delta of [
    { rules: undefined },
    { summary: { ...size.summary, byTier: undefined } },
    { complexity: { ...size.complexity, definitions: undefined } },
  ])
    assert.throws(() => read({ ...size, ...delta }, deps));
  for (const delta of [
    { files: [] },
    { status: "error" },
    { schemaVersion: "2" },
    { complexity: undefined },
  ]) {
    assert.throws(() => read({ ...size, ...delta }, deps));
  }
  for (const delta of [
    { workspaces: [] },
    { runtimeCycles: [] },
    { edges: [] },
    { testViolations: null },
    { exitCode: 2 },
    { mode: "check" },
  ]) {
    assert.throws(() => read(size, { ...deps, ...delta }));
  }
  repo.put("e2e/smoke.ts", 'import "../apps/web/src/index";');
  assert.throws(() => read(scanSize({ rootDir: repo.root, mode: "report" }), deps));
});

test("双报告保留各自对普通生成头、JS 测试目标的分类", (t) => {
  const repo = project(t);
  repo.put("apps/api/src/auto.ts", "// @generated\nexport {};\n" + "//\n".repeat(599));
  repo.put("apps/api/src/view.ts", 'import "../test/fixture.js";');
  repo.put("apps/api/test/fixture.js", "export {};");
  const result = repo.check();
  assert.equal(result.exitCode, 0, result.errors.join());
  assert.equal(result.warnings[0].lines, 601);
  assert.equal(result.added.length, 0);
});

const cli = fileURLToPath(new URL("./check-baseline.mjs", import.meta.url));
const ledger = "scripts/baseline/registry.json";
const page = "apps/web/src/pages/MomentPage.tsx";
const block = "SIZE_BLOCK_NEW_801_1000";
const priority = "SIZE_PRIORITY_GT_1000";
const item = (ruleId, object) => ({
  ruleId,
  object,
  domain: "Moment",
  reason: "页面仍编排离线队列",
  retire: "P3-04",
});

function project(t, entries = [], exceptions = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "governance-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(file, text) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  function git(...args) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  }
  function commit() {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  }
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  for (const dir of ["apps/api", "apps/web", "apps/machine", "packages/shared"]) {
    put(`${dir}/package.json`, JSON.stringify({ name: `@shiguang/${path.basename(dir)}` }));
    put(`${dir}/tsconfig.json`, "{}");
    put(`${dir}/src/index.ts`, "export {};");
  }
  const source = commit();
  function register(stock, approvals = []) {
    put(
      ledger,
      JSON.stringify({ schemaVersion: 1, source, entries: stock, exceptions: approvals }),
    );
  }
  register(entries, exceptions);
  const base = commit();
  function run(...args) {
    const child = spawnSync(process.execPath, [cli, "--format", "json", ...args], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(child.stderr, "");
    const report = JSON.parse(child.stdout);
    assert.equal(child.status, report.exitCode);
    return report;
  }
  return {
    root,
    put,
    register,
    commit,
    base,
    run,
    check: (...args) => run("--base", base, ...args),
  };
}

test("默认文本列明各类结果，拒绝重复指定可信参数，检查不改写登记", (t) => {
  const repo = project(t);
  const registry = path.join(repo.root, ledger);
  const before = fs.readFileSync(registry);
  repo.put(page, "//\n".repeat(601));
  const output = execFileSync(process.execPath, [cli, "--base", repo.base], {
    cwd: repo.root,
    encoding: "utf8",
  });
  for (const key of ["保留", "消除", "新增", "恶化", "例外", "异常", "提醒", "AST", page])
    assert.ok(output.includes(key), key);
  assert.deepEqual(fs.readFileSync(registry), before);
  assert.equal(repo.check("--base", repo.base).exitCode, 2);
});

test("旧环删除部分边后可同步缩小，不能重新加回已消除的边", (t) => {
  const a = "apps/api/src/a.ts";
  const b = "apps/api/src/b.ts";
  const c = "apps/api/src/c.ts";
  const small = item("CYCLE_RUNTIME", { edges: [edge(a, b), edge(b, a)] });
  const large = item("CYCLE_RUNTIME", { edges: [...small.object.edges, edge(a, c), edge(c, a)] });
  const repo = project(t, [large]);
  repo.put(a, 'import "./b";');
  repo.put(b, 'import "./a";');
  repo.put(c, 'import "./a";');
  assert.equal(repo.check().exitCode, 1);
  repo.register([small]);
  assert.equal(repo.check().exitCode, 0);
  const reduced = repo.commit();
  repo.put(a, 'import "./b"; import "./c";');
  repo.register([large]);
  assert.equal(repo.run("--base", reduced).exitCode, 1);
});

test("可信版本允许存量，拒绝同批提档和自行增加登记", (t) => {
  const repo = project(t, [item(block, page)]);
  repo.put(page, "//\n".repeat(1000));
  const before = repo.check();
  assert.equal(before.exitCode, 0);
  assert.equal(before.retained[0].lines, 1000);
  repo.put(page, "//\n".repeat(1001));
  repo.put("apps/api/src/new.ts", "//\n".repeat(801));
  repo.register([item(priority, page), item(block, "apps/api/src/new.ts")]);
  const after = repo.check();
  assert.equal(after.exitCode, 1);
  assert.equal(after.worsened[0].object, page);
  assert.equal(after.added[0].object, "apps/api/src/new.ts");
  assert.match(after.errors.join(), /基线/);
});

test("连续版本强制降档和删除，重犯、回填或同数迁移都不能沿用旧登记", (t) => {
  const repo = project(t, [item(priority, page)]);
  repo.put(page, "//\n".repeat(801));
  assert.equal(repo.check().exitCode, 1);
  repo.register([item(block, page)]);
  assert.equal(repo.check().exitCode, 0);
  const lower = repo.commit();
  repo.put(page, "//\n".repeat(1001));
  assert.equal(repo.run("--base", lower).worsened.length, 1);
  repo.put(page, "//\n".repeat(800));
  assert.equal(repo.run("--base", lower).exitCode, 1);
  repo.register([]);
  const shrunk = repo.run("--base", lower);
  assert.equal(shrunk.exitCode, 0);
  assert.equal(shrunk.removed[0].object, page);
  assert.equal(shrunk.warnings[0].lines, 800);
  assert.equal(shrunk.complexity.hardBlocking, false);
  const clean = repo.commit();
  const moved = "apps/web/src/features/moment/MomentPage.tsx";
  repo.put(moved, "//\n".repeat(801));
  const migration = repo.run("--base", lower);
  assert.equal(migration.removed.length, 1);
  assert.equal(migration.added[0].object, moved);
  assert.equal(migration.exitCode, 1);
  repo.register([item(block, page)]);
  repo.put(page, "//\n".repeat(801));
  const repeated = repo.run("--base", clean);
  assert.equal(repeated.exitCode, 1);
  assert.equal(repeated.added.length, 2);
});

function edge(source, target) {
  return { source, target, kind: "runtime", syntax: "side-effect", scope: "production" };
}

test("同一依赖有多份批准，收缩时保留哪份有效记录不受原登记顺序影响", (t) => {
  const source = "apps/web/src/lib/handoff.ts";
  const valid = { ...approval, ...item("WEB_TO_PAGE", edge(source, page)) };
  const other = {
    ...valid,
    retire: "P3-02",
    approval: "https://github.com/clerimia/shiguang/issues/1#issuecomment-456",
  };
  const repo = project(t, [], [other, valid]);
  repo.put(page, "export {};");
  repo.put(source, 'import "../pages/MomentPage";');
  repo.register([], [valid]);
  for (const phase of ["P3-03", "P3-01"]) {
    const result = repo.check("--phase", phase);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.exceptions, [valid]);
    assert.deepEqual(result.retiredExceptions, [other]);
  }
  repo.put(source, 'import "../pages/MomentPage"; import "../pages/MomentPage";');
  assert.equal(repo.check("--phase", "P3-03").exitCode, 1);
});

test("重复存量收缩可保留任一原登记，顺序不影响结果且每笔只能使用一次", (t) => {
  const source = "apps/web/src/lib/handoff.ts";
  const first = item("WEB_TO_PAGE", edge(source, page));
  const second = { ...first, reason: "另一处页面引用", retire: "P3-05" };
  const repo = project(t, [first, first, second]);
  repo.put(page, "export {};");
  const statement = 'import "../pages/MomentPage";\n';
  repo.put(source, statement.repeat(3));
  repo.register([second, first, first]);
  const reversed = repo.commit();
  repo.put(source, statement.repeat(2));
  for (const base of [repo.base, reversed]) {
    repo.register([second, first]);
    const valid = repo.run("--base", base);
    assert.equal(valid.exitCode, 0, valid.errors.join());
    assert.equal(valid.retained.length, 2);
    assert.deepEqual(valid.removed, [first]);
    repo.register([first, first]);
    const other = repo.run("--base", base);
    assert.equal(other.exitCode, 0, other.errors.join());
    assert.deepEqual(other.removed, [second]);
    for (const invalid of [
      [second, second],
      [first, { ...second, retire: "P3-06" }],
    ]) {
      repo.register(invalid);
      assert.equal(repo.run("--base", base).exitCode, 1);
    }
  }
  repo.register([second, first]);
  const reduced = repo.commit();
  repo.put(source, statement.repeat(3));
  repo.register([first, first, second]);
  const replay = repo.run("--base", reduced);
  assert.equal(replay.exitCode, 1);
  assert.equal(replay.added.length, 1);
});

test("行号和顺序漂移保留原依赖，重复声明、目标、类型和语法变化逐项比较", (t) => {
  const source = "apps/web/src/lib/handoff.ts";
  const other = "apps/web/src/pages/ChatPage.tsx";
  const one = item("WEB_TO_PAGE", edge(source, page));
  const two = item("WEB_TO_PAGE", edge(source, other));
  const repo = project(t, [one, two]);
  repo.register([two, one]);
  repo.put(page, "export type Moment = string;");
  repo.put(other, "export {};");
  repo.put(source, '\nimport "../pages/ChatPage";\n\nimport "../pages/MomentPage";');
  const stable = repo.check();
  assert.equal(stable.exitCode, 0);
  assert.equal(stable.retained.length, 2);
  assert.equal(stable.retained[1].line, 4);
  repo.put(source, 'import "../pages/ChatPage"; import "../pages/ChatPage";');
  repo.register([two]);
  const replaced = repo.check();
  assert.equal(replaced.exitCode, 1);
  assert.equal(replaced.added[0].object.target, other);
  assert.deepEqual(replaced.removed, [one]);
  repo.put(
    source,
    'import type { Moment } from "../pages/MomentPage"; export * from "../pages/ChatPage";',
  );
  repo.register([]);
  const changed = repo.check();
  assert.equal(changed.added.length, 2);
  assert.equal(changed.added[0].object.kind, "type");
  assert.equal(changed.added[1].object.syntax, "export");
});

test("环的代表路径可漂移，同成员新增内部边仍拦截，纯类型环和动态未知只报告", (t) => {
  const a = "apps/api/src/a.ts";
  const b = "apps/api/src/b.ts";
  const c = "apps/api/src/c.ts";
  const cycle = item("CYCLE_RUNTIME", { edges: [edge(c, a), edge(a, b), edge(a, c), edge(b, a)] });
  const repo = project(t, [cycle]);
  repo.put(a, 'import "./c"; import "./b";');
  repo.put(b, 'import "./a";');
  repo.put(c, 'import "./a";');
  const original = repo.check();
  assert.equal(original.exitCode, 0);
  assert.equal(original.retained[0].object.edges.length, 4);
  repo.put(a, 'import "./b"; import "./c";');
  assert.equal(repo.check().exitCode, 0);
  repo.put(b, 'import "./a"; import "./c";');
  const expanded = repo.check();
  assert.equal(expanded.exitCode, 1);
  assert.equal(expanded.added[0].object.edges.length, 5);
  repo.put(a, 'import type { B } from "./b"; import(name);');
  repo.register([]);
  const review = repo.check();
  assert.equal(review.exitCode, 0);
  assert.equal(review.typeCycles.length, 1);
  assert.equal(review.limitations[0].ruleId, "DYNAMIC_UNKNOWN");
  repo.put("apps/machine/test/p.test.ts", 'import "../../../packages/shared/src/index";');
  const tests = repo.check();
  assert.equal(tests.exitCode, 1);
  assert.equal(tests.added[0].object.scope, "test");
  assert.equal(tests.added[0].ruleId, "PACKAGE_PRIVATE");
});

const approval = {
  ...item(block, page),
  owner: "maintainer",
  approval: "https://github.com/clerimia/shiguang/issues/1#issuecomment-123",
};

test("执行阶段与回收期限须属于定稿路线，未知编号不能延长批准", (t) => {
  const last = { ...approval, retire: "P8-01" };
  const repo = project(t, [], [last]);
  repo.put(page, "//\n".repeat(801));
  assert.equal(repo.check("--phase", "P8-01").exitCode, 0);
  assert.equal(repo.check("--phase", "P3-08").exitCode, 2);
  const invalid = { ...last, retire: "P8-99" };
  repo.register([], [invalid]);
  assert.equal(repo.check("--phase", "P8-01").exitCode, 2);
  const badBase = repo.commit();
  assert.equal(repo.run("--base", badBase, "--phase", "P8-01").exitCode, 2);
  repo.register([{ ...item(block, page), retire: "P4-04" }]);
  assert.equal(repo.check("--phase", "P3-01").exitCode, 2);
});

test("方括号属于精确文件名，批准不能匹配同目录其他页面", (t) => {
  const object = "apps/web/src/pages/[id].tsx";
  const repo = project(t, [], [{ ...approval, object }]);
  repo.put(object, "//\n".repeat(801));
  assert.equal(repo.check("--phase", "P3-02").exitCode, 0);
  repo.put("apps/web/src/pages/i.tsx", "//\n".repeat(801));
  assert.equal(repo.check("--phase", "P3-02").exitCode, 1);
});

test("例外只接受可信提交的原对象、档位和期限，消除后同步回收", (t) => {
  const repo = project(t, [], [approval]);
  repo.put(page, "//\n".repeat(801));
  const valid = repo.check("--phase", "P3-03");
  assert.equal(valid.exitCode, 0);
  assert.equal(valid.exceptions[0].approval, approval.approval);
  assert.equal(repo.check().exitCode, 2);
  assert.equal(repo.check("--phase", "P3-05").exitCode, 1);
  repo.register([], [{ ...approval, retire: "P4-01" }]);
  assert.equal(repo.check("--phase", "P3-05").exitCode, 1);
  repo.register([], [approval]);
  repo.put(page, "//\n".repeat(1001));
  assert.equal(repo.check("--phase", "P3-02").exitCode, 1);
  repo.put(page, "export {};");
  assert.equal(repo.check("--phase", "P3-02").exitCode, 1);
  repo.register([]);
  assert.equal(repo.check("--phase", "P3-05").exitCode, 0);
  const clean = repo.commit();
  repo.put(page, "//\n".repeat(801));
  repo.register([], [approval]);
  assert.equal(repo.run("--base", clean, "--phase", "P3-02").exitCode, 1);
});

test("缺少可信提交、登记损坏、范围不精确或批准信息不全时停止比较", (t) => {
  const repo = project(t);
  assert.equal(repo.run().exitCode, 2);
  assert.equal(repo.run("--base", "0".repeat(40)).exitCode, 2);
  repo.put(ledger, "{");
  assert.equal(repo.check().exitCode, 2);
  repo.put(page, "//\n".repeat(801));
  for (const invalid of [
    { owner: " " },
    { domain: undefined },
    { reason: "" },
    { retire: "P3" },
    { approval: "https://github.com/clerimia/shiguang/issues/1" },
    { object: "apps/web/src/*.tsx" },
    { ruleId: "SIZE_OK" },
    { wildcard: true },
  ]) {
    repo.register([], [{ ...approval, ...invalid }]);
    const bad = repo.commit();
    const report = repo.run("--base", bad, "--phase", "P3-01");
    assert.equal(report.exitCode, 2, JSON.stringify(invalid));
    assert.match(report.errors[0], /例外/);
  }
});
