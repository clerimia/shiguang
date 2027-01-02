import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scanRepository as scanDeps } from "../check-deps.mjs";
import { DEFAULT_WORKSPACES, scanRepository as scanSize } from "../check-size.mjs";
import { collect } from "./reports.mjs";

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baseline-size-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of DEFAULT_WORKSPACES) {
    const workspace = path.join(root, dir);
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "package.json"),
      JSON.stringify({ name: `@shiguang/${path.basename(dir)}` }),
    );
    fs.writeFileSync(path.join(workspace, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(workspace, "src/index.ts"), "export {};");
  }
  return {
    root,
    size: () => scanSize({ rootDir: root, mode: "report" }),
    deps: () => scanDeps({ root, mode: "report" }),
  };
}

for (const lines of [800, 1000]) {
  test(`源码由 ${lines} 增至 ${lines + 1} 行时拒绝仍然自洽的旧规模报告`, (t) => {
    const repo = project(t);
    const file = path.join(repo.root, "apps/api/src/index.ts");
    fs.writeFileSync(file, "//\r\n".repeat(lines));
    const stale = repo.size();
    fs.appendFileSync(file, "\r\n");
    const deps = repo.deps();
    const current = collect(repo.size(), deps, repo.root);
    assert.equal(current.findings[0].lines, lines + 1);
    assert.throws(() => collect(stale, deps, repo.root), /检查结果不完整或不一致/);
  });
}

test("依赖扫描排除带生成头的普通 TS，规模报告仍须包含该文件", (t) => {
  const repo = project(t);
  const stale = repo.size();
  const file = "apps/api/src/auto.ts";
  fs.writeFileSync(path.join(repo.root, file), "// @generated\n" + "//\n".repeat(800));
  const deps = repo.deps();
  assert.deepEqual(deps.generated, [file]);
  assert.equal(collect(repo.size(), deps, repo.root).findings[0].object, file);
  assert.throws(() => collect(stale, deps, repo.root), /检查结果不完整或不一致/);
});

test("规模复扫解析失败时不能沿用旧报告，错误包含源码位置", (t) => {
  const repo = project(t);
  const file = path.join(repo.root, "apps/api/src/auto.ts");
  fs.writeFileSync(file, "// @generated\nexport {};");
  const stale = repo.size();
  fs.writeFileSync(file, "// @generated\nexport const x = ;");
  const deps = repo.deps();
  assert.throws(() => collect(stale, deps, repo.root), /check-size.*apps\/api\/src\/auto\.ts/);
});

test("完整规模报告允许 JSON 往返和不同生成时间，拒绝缺项或错误的分布与汇总", async (t) => {
  const repo = project(t);
  fs.writeFileSync(path.join(repo.root, "apps/api/src/index.ts"), "export const f = (x) => x;");
  const size = JSON.parse(JSON.stringify(repo.size()));
  size.generatedAt = "2025-01-01T00:00:00.000Z";
  const deps = repo.deps();
  assert.equal(collect(size, deps, repo.root).complexity.functions.total, 1);
  for (const [name, change] of [
    ["缺生成时间", (s) => delete s.generatedAt],
    ["生成时间无效", (s) => (s.generatedAt = "2025-02-30T00:00:00.000Z")],
    ["缺排除项分类统计", (s) => delete s.summary.exclusionsByCategory],
    ["缺建议", (s) => delete s.files[0].suggestedAction],
    ["缺文件复杂度", (s) => delete s.files[0].complexity],
    ["缺函数总数", (s) => delete s.complexity.functions.total],
    ["缺排除原因", (s) => delete s.exclusions[0].reason],
    ["工作区行数错误", (s) => s.summary.byWorkspace["apps/api"].lines++],
    ["工作区档位错误", (s) => s.summary.byWorkspace["apps/api"].byTier.normal++],
    ["参数分布错误", (s) => s.complexity.parameters.histogram[1]++],
    ["嵌套分布错误", (s) => s.complexity.nesting.histogram[0]++],
    ["热点位置错误", (s) => s.complexity.hotspots.longestFunctions[0].startLine++],
  ]) {
    await t.test(name, () => {
      const invalid = JSON.parse(JSON.stringify(size));
      change(invalid);
      assert.throws(() => collect(invalid, deps, repo.root), /检查结果不完整或不一致/);
    });
  }
});
