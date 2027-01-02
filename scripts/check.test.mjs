import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

const cli = fileURLToPath(new URL("./check.mjs", import.meta.url));

test("递归类型检查不能因某个 workspace 缺少脚本而静默通过", () => {
  for (const dir of ["packages/shared", "apps/api", "apps/web", "apps/machine"]) {
    const manifest = new URL(`../${dir}/package.json`, import.meta.url);
    const { scripts } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.ok(scripts.typecheck?.trim(), `${dir} 缺少 typecheck`);
  }
});

function check(t, args, { failScript, pnpmMissing, platform = "linux" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pnpm = path.join(root, "pnpm.cjs");
  fs.writeFileSync(
    pnpm,
    `if (process.argv.includes(process.env.FAIL_SCRIPT)) process.exitCode = 17;`,
  );
  const host = path.join(root, "host.cjs");
  fs.writeFileSync(host, `Object.defineProperty(process, 'platform', {value: '${platform}'});`);
  const child = spawnSync(process.execPath, ["--require", host, cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, npm_execpath: pnpmMissing ? undefined : pnpm, FAIL_SCRIPT: failScript },
  });
  return { status: child.status, log: child.stdout + child.stderr };
}

test("快速反馈明确列出未执行项，中途失败不会被后续通过覆盖", (t) => {
  const result = check(t, ["--quick"], { failScript: "lint" });
  assert.equal(result.status, 1);
  assert.match(result.log, /失败.*lint.*17/);
  assert.match(result.log, /通过.*typecheck:e2e/);
  assert.match(result.log, /未执行.*test:e2e.*快速/);
  assert.match(result.log, /未执行.*build.*快速/);
  assert.doesNotMatch(result.log, /完整检查通过/);
});

const base = ["--base", "a".repeat(40)];

test("缺少 pnpm 或宿主不支持均须指明未执行项并拒绝完整通过", (t) => {
  const missing = check(t, ["--quick"], { pnpmMissing: true });
  assert.equal(missing.status, 1);
  assert.match(missing.log, /未执行.*lint.*pnpm/);
  const foreign = check(t, base, { platform: "darwin" });
  assert.equal(foreign.status, 1);
  assert.match(foreign.log, /未执行.*test:installer.*Linux/);
  assert.match(foreign.log, /未执行.*check:go.*Linux/);
  assert.match(foreign.log, /通过.*build/);
  assert.doesNotMatch(foreign.log, /完整检查通过/);
});

test("完整检查需要可信版本、工具和守卫、四包、浏览器、Linux 与构建证据", (t) => {
  const all = check(t, base);
  assert.equal(all.status, 0, all.log);
  for (const name of [
    "check:architecture",
    "test:size",
    "test:deps",
    "test:baseline",
    "test:guards",
    "test:check",
    "test:e2e",
    "test:browser-gate",
    "test:installer",
    "check:go",
    "build",
  ]) {
    assert.match(all.log, new RegExp(`通过 +${name}\\b`));
  }
  for (const dir of ["packages/shared", "apps/api", "apps/web", "apps/machine"]) {
    for (const script of ["typecheck", "test"])
      assert.ok(all.log.includes(`--dir ${dir} run ${script}`));
  }
  assert.match(all.log, /完整检查通过/);
  const noBase = check(t, []);
  assert.equal(noBase.status, 1);
  assert.match(noBase.log, /未执行.*check:architecture.*--base/);
});

function nonCiEnv(overrides = {}) {
  const allowed = [
    "PATH",
    "Path",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "TEMP",
    "TMP",
    "TMPDIR",
    "PATHEXT",
    "WINDIR",
    "APPDATA",
    "LOCALAPPDATA",
  ];
  const env = {};
  for (const key of allowed) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...overrides };
}

function createFakeRunner(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, "args.log");
  const pnpm = path.join(root, "pnpm.cjs");
  fs.writeFileSync(
    pnpm,
    `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, process.argv.slice(2).join(" ") + "\\n");`,
  );
  const host = path.join(root, "host.cjs");
  fs.writeFileSync(host, `Object.defineProperty(process, "platform", { value: "linux" });`);
  const env = nonCiEnv({ npm_execpath: pnpm });
  const run = (...args) =>
    spawnSync(process.execPath, ["--require", host, cli, ...args], {
      encoding: "utf8",
      env,
    });
  const invocations = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/) : [];
  return { root, env, logFile, run, invocations };
}

test("完整入口向四包与安装沙盒传递 --allowOnly=false，非 CI 宿主拒绝聚焦并保留平台 skipIf", (t) => {
  const runner = createFakeRunner(t, "check-allow-only-");
  const run = runner.run(...base);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const invocations = runner.invocations();
  for (const expected of [
    "--dir packages/shared run test --allowOnly=false",
    "--dir apps/machine run test --allowOnly=false",
    "--dir apps/web run test --allowOnly=false",
    "--dir apps/api run test --allowOnly=false",
    "test:installer --allowOnly=false",
  ]) {
    assert.ok(invocations.includes(expected), `缺少 ${expected}`);
  }

  // 在干净的非 CI 环境变量下（剥离 CI / GITHUB_ACTIONS 等 std-env 变量）用真实 Vitest 验证聚焦拦截
  const vitestBin = fileURLToPath(
    new URL("../packages/shared/node_modules/vitest/vitest.mjs", import.meta.url),
  );
  const vitestEntry = JSON.stringify(
    new URL("../packages/shared/node_modules/vitest/dist/index.js", import.meta.url).href,
  );
  const onlyFile = path.join(runner.root, "only.test.mjs");
  fs.writeFileSync(
    onlyFile,
    `import { it, expect } from ${vitestEntry};
    it.only("focused", () => expect(1).toBe(1));
    it("unexecuted", () => expect(1).toBe(2));\n`,
  );
  const plainOnly = spawnSync(process.execPath, [vitestBin, "run", "only.test.mjs"], {
    cwd: runner.root,
    encoding: "utf8",
    env: runner.env,
  });
  assert.equal(plainOnly.status, 0, "对照基线：非 CI 下默认允许 .only");
  const blockedOnly = spawnSync(
    process.execPath,
    [vitestBin, "run", "--allowOnly=false", "only.test.mjs"],
    { cwd: runner.root, encoding: "utf8", env: runner.env },
  );
  assert.notEqual(blockedOnly.status, 0, "禁止聚焦时必须非零退出");

  const skipFile = path.join(runner.root, "skip.test.mjs");
  fs.writeFileSync(
    skipFile,
    `import { it, expect } from ${vitestEntry};
    it.skipIf(true)("platform skipped", () => expect(1).toBe(2));
    it("normal", () => expect(1).toBe(1));\n`,
  );
  const allowedSkip = spawnSync(
    process.execPath,
    [vitestBin, "run", "--allowOnly=false", "skip.test.mjs"],
    { cwd: runner.root, encoding: "utf8", env: runner.env },
  );
  assert.equal(allowedSkip.status, 0, allowedSkip.stdout + allowedSkip.stderr);
});

test("拒绝重复参数且不执行任何检查，合法单次 --base 与 --phase（含空串）原样转发", (t) => {
  const runner = createFakeRunner(t, "check-dup-");

  for (const args of [
    ["--base", "0".repeat(40), "--base", "a".repeat(40)],
    ["--base", "a".repeat(40), "--phase", "P2-06", "--phase", "P3-01"],
    ["--quick", "--quick"],
  ]) {
    const dup = runner.run(...args);
    assert.equal(dup.status, 2, args.join(" "));
    assert.equal(fs.existsSync(runner.logFile), false, `重复参数不应执行命令: ${args.join(" ")}`);
    assert.doesNotMatch(dup.stdout + dup.stderr, /完整检查通过|00000000|P3-01/);
  }

  const emptyPhase = runner.run("--base", "a".repeat(40), "--phase", "");
  assert.equal(emptyPhase.status, 0, emptyPhase.stdout + emptyPhase.stderr);
  assert.ok(runner.invocations().includes(`check:architecture --base ${"a".repeat(40)} --phase `));

  const single = runner.run("--base", "a".repeat(40), "--phase", "P2-06");
  assert.equal(single.status, 0, single.stdout + single.stderr);
  assert.ok(
    runner.invocations().includes(`check:architecture --base ${"a".repeat(40)} --phase P2-06`),
  );
});
