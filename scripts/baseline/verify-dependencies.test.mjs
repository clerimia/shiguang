import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scanRepository as scanDeps } from "../check-deps.mjs";
import { DEFAULT_WORKSPACES, scanRepository as scanSize } from "../check-size.mjs";
import { collect } from "./reports.mjs";

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baseline-deps-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(file, text) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  for (const dir of DEFAULT_WORKSPACES) {
    put(`${dir}/package.json`, JSON.stringify({ name: `@shiguang/${path.basename(dir)}` }));
    put(`${dir}/tsconfig.json`, "{}");
    put(`${dir}/src/index.ts`, "export {};");
  }
  function scan() {
    const size = scanSize({ rootDir: root, mode: "report" });
    const deps = scanDeps({ root, mode: "report" });
    assert.deepEqual(size.errors, []);
    assert.deepEqual(deps.errors, []);
    return { size, deps, root };
  }
  return { put, scan };
}

test("跨包归属和对应违规同时丢失时拒绝干净报告", (t) => {
  const { put, scan } = project(t);
  put("apps/web/src/index.ts", 'import "../../../packages/shared/src/index";');
  const { size, deps, root } = scan();
  assert.equal(deps.edges[0].targetWorkspace, "packages/shared");
  assert.deepEqual(
    collect(size, deps, root).findings.map((item) => item.ruleId),
    ["PACKAGE_PRIVATE"],
  );
  delete deps.edges[0].targetWorkspace;
  deps.violations = [];
  deps.status = "clean";
  assert.throws(() => collect(size, deps, root), /检查结果不完整或不一致/);
});

for (const [field, value] of [
  ["target", ""],
  ["resolution", "alias"],
  ["scope", "test"],
  ["kind", "type"],
]) {
  test(`没有违规的声明也要核实 ${field}`, (t) => {
    const { put, scan } = project(t);
    put("apps/api/src/service.ts", 'import "./index";');
    const { size, deps, root } = scan();
    assert.equal(deps.status, "clean");
    assert.notEqual(deps.edges[0][field], value);
    deps.edges[0][field] = value;
    assert.throws(() => collect(size, deps, root), /检查结果不完整或不一致/);
  });
}

test("仅更改别名指向也会使旧报告失效", (t) => {
  const { put, scan } = project(t);
  const alias = (target) =>
    put(
      "apps/web/tsconfig.json",
      JSON.stringify({ compilerOptions: { paths: { lib: [target] } } }),
    );
  put("apps/web/src/index.ts", 'import "lib";');
  put("apps/web/src/a.ts", "export {};");
  put("apps/web/src/b.ts", "export {};");
  alias("./src/a.ts");
  const { size, deps, root } = scan();
  assert.equal(deps.edges[0].target, "apps/web/src/a.ts");
  assert.deepEqual(collect(size, deps, root).findings, []);
  alias("./src/b.ts");
  assert.equal(scan().deps.edges[0].target, "apps/web/src/b.ts");
  assert.throws(() => collect(size, deps, root), /检查结果不完整或不一致/);
});

function mixedProject(t) {
  const { put, scan } = project(t);
  put("apps/api/src/index.ts", 'import "./index"; import "../test/data"; import(name);');
  put("apps/api/test/data.ts", 'import "../../web/src/index";');
  put("apps/api/src/auto.ts", '// @generated\nimport "./missing";');
  put("apps/web/src/index.ts", 'export type { T } from "./index";');
  put("e2e/smoke.ts", 'import "./helper";');
  put("e2e/helper.ts", "export {};");
  return scan();
}

test("原始和 JSON 往返报告均保留生产、测试、生成文件及动态导入的口径", (t) => {
  const reports = mixedProject(t);
  for (const { size, deps, root } of [reports, JSON.parse(JSON.stringify(reports))]) {
    const { findings, typeCycles, limitations } = collect(size, deps, root);
    assert.deepEqual(
      findings.map((item) => item.ruleId),
      ["PRODUCTION_TO_TEST", "PACKAGE_PRIVATE", "APP_TO_APP", "CYCLE_RUNTIME"],
    );
    assert.equal(typeCycles[0].ruleId, "CYCLE_TYPE");
    assert.equal(limitations[0].ruleId, "DYNAMIC_UNKNOWN");
  }
});

test("拒绝缺失的生成物、违规、环、动态导入限制和错误状态", (t) => {
  const { size, deps, root } = mixedProject(t);
  for (const key of [
    "generated",
    "violations",
    "testViolations",
    "runtimeCycles",
    "typeCycles",
    "allGroups",
    "limitations",
  ]) {
    assert.ok(deps[key].length, key);
    assert.throws(() => collect(size, { ...deps, [key]: [] }, root), /检查结果不完整或不一致/, key);
  }
  assert.throws(() => collect(size, { ...deps, status: "clean" }, root), /依赖状态/);
});
