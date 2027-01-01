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
