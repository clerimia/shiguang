import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { Buffer } from "node:buffer";
import { scanRepository } from "./check-deps.mjs";

const cli = fileURLToPath(new URL("./check-deps.mjs", import.meta.url));
const web = "apps/web/src";
const api = "apps/api/src";
const machine = "apps/machine/src";
const shared = "packages/shared/src";

function put(root, name, text) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t, sources = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deps-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const src of [web, api, machine, shared]) {
    const dir = path.dirname(src);
    const name = `@shiguang/${path.basename(dir)}`;
    const exports =
      src === shared
        ? { ".": "./src/index.ts", "./chat": { import: "./src/contracts.ts" } }
        : { ".": "./src/index.ts" };
    put(root, `${dir}/package.json`, JSON.stringify({ name, exports, type: "module" }));
    const paths = src === web ? { "@/*": ["./src/*"] } : {};
    put(
      root,
      `${dir}/tsconfig.json`,
      JSON.stringify({
        compilerOptions: { moduleResolution: src === machine ? "NodeNext" : "Bundler", paths },
      }),
    );
    put(root, `${src}/index.ts`, "export const value = 1;");
  }
  put(root, `${shared}/contracts.ts`, "export type Item = string;");
  for (const [name, text] of Object.entries(sources)) put(root, name, text);
  return root;
}

function scan(root) {
  const result = scanRepository({ root });
  assert.deepEqual(result.errors, []);
  return result;
}

function run(root, ...args) {
  const child = spawnSync(process.execPath, [cli, "--root", root, "--format", "json", ...args], {
    encoding: "utf8",
  });
  assert.equal(child.stderr, "");
  const report = JSON.parse(child.stdout);
  assert.equal(child.status, report.exitCode);
  return report;
}

function hits(items, ruleId) {
  return items.filter((item) => item.ruleId === ruleId).map((item) => item.chain[0].specifier);
}

test("合法公开操作、外壳与组合根、仅类型 SQLite、独立 Machine、排除项", (t) => {
  const root = fixture(t, {
    [`${web}/components/Layout.tsx`]:
      'import "@/pages/ChatPage"; import "../pages/MomentStreamPage";',
    [`${web}/pages/ChatPage.tsx`]: 'import { value } from "@shiguang/shared";',
    [`${web}/pages/MomentStreamPage.tsx`]:
      'import "@/lib/handoff"; import "@/lib/stream-helpers"; import "@/features/chat";',
    [`${web}/features/chat/index.ts`]: 'export * from "./internal";',
    [`${web}/features/chat/internal.ts`]: "export {};",
    [`${web}/lib/handoff.ts`]: 'import type { Item } from "@shiguang/shared/chat";',
    [`${web}/lib/stream-helpers.ts`]: "export {};",
    [`${web}/lib/ws-frame-router.ts`]: 'import "./query-keys";',
    [`${web}/lib/query-keys.ts`]: "export {};",
    [`${web}/lib/machine-view-session.ts`]: 'import "./api";',
    [`${web}/lib/api.ts`]: "export {};",
    [`${api}/http/routes/moments.ts`]: 'import "../../durable/user-hub";',
    [`${api}/durable/user-hub.ts`]:
      'import "./repos/memory"; import "../services/profile"; import "../domains/task/task.repo"; import "../agent/run"; import "../channels/in";',
    [`${api}/durable/repos/memory.ts`]: 'import "../../lib/approval-policy";',
    [`${api}/lib/approval-policy.ts`]: "export {};",
    [`${api}/services/profile.ts`]: 'import type { SqliteExecutor } from "../durable/sqlite";',
    [`${api}/durable/sqlite.ts`]: "export type SqliteExecutor = unknown;",
    [`${api}/channels/in.ts`]: "export {};",
    [`${api}/agent/run.ts`]: 'import "@shiguang/shared";',
    [`${api}/domains/task/task.repo.ts`]: "export {};",
    [`${api}/domains/task/task.service.ts`]: 'import "./task.repo"; import "../moment";',
    [`${api}/domains/moment/index.ts`]: "export {};",
    [`${machine}/protocol.ts`]:
      'import type { value } from "@shiguang/shared"; import type { Item } from "@shiguang/shared/chat"; import "node:fs";',
    [`${web}/main.tsx`]: 'import "./styles.css"; import "react";',
    [`${api}/generated/bundle.ts`]: "const =",
    [`${api}/generated-elsewhere.ts`]: "// @generated\nconst =",
    "apps/api/dist/bad.ts": "const =",
    "apps/api/test/helper.ts": 'import "../src/index";',
    "e2e/sample.spec.ts": "export {};",
  });
  const report = run(root);
  assert.equal(report.status, "clean");
  assert.equal(report.exitCode, 0);
  assert.equal(report.generated.length, 2);
  assert.equal(
    report.edges.find((edge) => edge.specifier === "@shiguang/shared/chat").target,
    `${shared}/contracts.ts`,
  );
  assert.equal(
    report.edges.find((edge) => edge.specifier === "@/pages/ChatPage").target,
    `${web}/pages/ChatPage.tsx`,
  );
  assert.equal(report.edges.filter((edge) => edge.scope === "test").length, 1);
  assert.deepEqual(run(root, "--mode", "report"), { ...report, mode: "report" });
});

test("跨包路径和包名分别判定，测试越界单列，重跑输出稳定", (t) => {
  const root = fixture(t, {
    [`${web}/caller.ts`]: `import type { Item } from "@shiguang/shared/src/contracts";
      import "../../../packages/shared/src/index";
      export * from "@shiguang/api"; import "../../api/src/index";`,
    [`${shared}/other.ts`]: 'import "@shiguang/web"; import "../../../apps/web/src/index";',
    [`${machine}/consumer.ts`]:
      'import { type Item, value } from "@shiguang/shared"; import "../../../packages/shared/src/index.js";',
    "apps/machine/test/protocol-p1.test.ts": 'import "../../../packages/shared/src/contracts.js";',
  });
  const report = run(root);
  assert.equal(report.exitCode, 1);
  const { violations, testViolations } = report;
  assert.deepEqual(hits(violations, "APP_TO_APP"), ["@shiguang/api", "../../api/src/index"]);
  assert.deepEqual(hits(violations, "SHARED_TO_APP"), [
    "@shiguang/web",
    "../../../apps/web/src/index",
  ]);
  assert.deepEqual(hits(violations, "MACHINE_SHARED_RUNTIME"), [
    "@shiguang/shared",
    "../../../packages/shared/src/index.js",
  ]);
  assert.equal(hits(violations, "PACKAGE_PRIVATE").length, 5);
  assert.equal(testViolations.length, 1);
  assert.equal(testViolations[0].target, `${shared}/contracts.ts`);
  assert.equal(testViolations[0].ruleId, "PACKAGE_PRIVATE");
  assert.deepEqual(run(root, "--mode=report"), { ...report, mode: "report", exitCode: 0 });
  assert.deepEqual(run(root), report);
});

test("私有子路径即使没有可解析实现也不当成外部依赖", (t) => {
  const root = fixture(t, { [`${web}/caller.ts`]: 'import "@shiguang/shared/not-exported";' });
  assert.deepEqual(hits(scan(root).violations, "PACKAGE_PRIVATE"), [
    "@shiguang/shared/not-exported",
  ]);
});

test("装配许可不传播到相邻文件，跨域私有、纯规则、服务与仓储反向引用", (t) => {
  const root = fixture(t, {
    [`${web}/components/Neighbor.tsx`]: 'import "@/pages/ChatPage";',
    [`${web}/components/ui/button.tsx`]: 'import "@/lib/handoff"; import "@/pages/ChatPage";',
    [`${web}/lib/handoff.ts`]: 'import "../pages/ChatPage";',
    [`${web}/lib/stream-helpers.ts`]: 'import "react"; import "react-router-dom";',
    [`${web}/pages/ChatPage.tsx`]: "export {};",
    [`${web}/features/moment/model.ts`]: 'export type { Item } from "@/features/chat/internal";',
    [`${web}/features/chat/internal.ts`]: "export type Item = string;",
    [`${api}/durable/neighbor.ts`]: 'import "./repos/memory";',
    [`${api}/durable/repos/memory.ts`]:
      'import "../../services/profile"; import "../moment-lifecycle";',
    [`${api}/durable/moment-lifecycle.ts`]: "export {};",
    [`${api}/services/profile.ts`]: "export {};",
    [`${api}/services/recovery.ts`]: 'import "../durable/schema"; import "../agent/policy";',
    [`${api}/durable/schema.ts`]: "export {};",
    [`${api}/agent/policy.ts`]: "export {};",
    [`${api}/agent/extensions/tool.ts`]:
      'import { type Result, rule } from "../../durable/repos/memory";',
    [`${api}/http/routes/memory.ts`]:
      'import "../../agent/policy"; import "../../durable/repos/memory";',
    [`${api}/domains/chat/chat.service.ts`]: 'import "../moment/moment.repo";',
    [`${api}/domains/moment/moment.repo.ts`]: "export {};",
  });
  const { violations } = scan(root);
  const expected = {
    DOMAIN_PRIVATE: 2,
    WEB_TO_PAGE: 3,
    WEB_UI_BUSINESS: 1,
    WEB_RULE_REACT: 2,
    API_PRIVATE_REPO: 4,
    API_HTTP_AGENT: 1,
    API_REPO_UPWARD: 2,
    API_SERVICE_AGENT: 1,
    API_SERVICE_DURABLE: 1,
  };
  for (const [rule, count] of Object.entries(expected))
    assert.equal(hits(violations, rule).length, count, rule);
  for (const item of violations) {
    assert.ok(
      item.source && item.target && item.line && item.column && item.suggestion && item.kind,
    );
    assert.equal(item.chain.length, 1);
  }
});

test("语法覆盖与动态盲区，纯类型重导出不产生运行时环", (t) => {
  const root = fixture(t, {
    [`${shared}/a.ts`]: `import './b'; import type { T } from './b'; import { type T } from './b';
      import Value, { type T } from './b'; export { type T, value } from './b';
      export type * from './b'; export { type T } from './b'; export * as lib from './b';
      type T = import('./b').T; import('./b.js'); import(\u0060./b\u0060); import('./' + 'b'); import(name);`,
    [`${shared}/b.ts`]: 'export type { T } from "./a";',
  });
  const report = scan(root);
  assert.deepEqual(
    report.edges.slice(0, -1).map((e) => e.kind),
    [
      "runtime",
      "type",
      "type",
      "mixed",
      "mixed",
      "type",
      "type",
      "runtime",
      "type",
      "runtime",
      "runtime",
      "runtime",
    ],
  );
  assert.equal(report.limitations[0].ruleId, "DYNAMIC_UNKNOWN");
  assert.equal(report.status, "incomplete");
  assert.equal(report.typeCycles.length, 1);
  assert.equal(report.runtimeCycles.length, 0);
});

test("运行时环与类型环重叠、非字典序间接环、自环及测试越界互不抵消", (t) => {
  const root = fixture(t, {
    [`${api}/a.ts`]: 'export { type T, value } from "./c";',
    [`${api}/c.ts`]: 'import("./b");',
    [`${api}/b.ts`]: 'import "./a"; import type { T } from "./d";',
    [`${api}/d.ts`]: 'export * from "./a";',
    [`${api}/self.ts`]: 'import "./self";',
    [`${web}/x.ts`]: 'import { type T, value } from "./y";',
    [`${web}/y.ts`]: 'export * from "./x";',
    [`${web}/z.ts`]: 'import "./z.spec";',
    [`${web}/z.spec.ts`]: 'import "./z"; import "@shiguang/shared/src/index";',
  });
  const report = scan(root);
  assert.equal(report.runtimeCycles.length, 3);
  assert.equal(report.typeCycles.length, 1);
  assert.equal(report.testViolations.length, 1);
  assert.equal(report.violations[0].ruleId, "PRODUCTION_TO_TEST");
  for (const { chain, ruleId } of [...report.runtimeCycles, ...report.typeCycles]) {
    assert.equal(
      chain.some((edge) => edge.kind === "type"),
      ruleId === "CYCLE_TYPE",
    );
    for (const [i, edge] of chain.entries()) {
      assert.ok(report.edges.includes(edge));
      assert.equal(edge.target, chain[(i + 1) % chain.length].source);
    }
  }
});

test("只有测试越界也拦截，只有类型环则单列复核", (t) => {
  const root = fixture(t, {
    [`${api}/a.ts`]: 'import type { B } from "./b";',
    [`${api}/b.ts`]: 'export type * from "./a";',
  });
  const result = scan(root);
  assert.equal(result.exitCode, 0);
  assert.equal(result.typeCycles.length, 1);
  put(root, "apps/machine/test/protocol.ts", 'import "@shiguang/shared/src/contracts";');
  const report = scan(root);
  assert.equal(report.exitCode, 1);
  assert.equal(report.violations.length, 0);
  assert.equal(report.testViolations.length, 1);
});

test("读取测试文件失败时两种模式都不返回干净结果", (t) => {
  const root = fixture(t, { "apps/api/test/probe.ts": "export {};" });
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === path.join(root, "apps/api/test/probe.ts")) throw new Error("模拟拒绝读取");
    return read(file, ...args);
  });
  for (const mode of ["check", "report"]) {
    const report = scanRepository({ root, mode });
    assert.equal(report.exitCode, 2);
    assert.match(report.errors[0].message, /拒绝读取/);
  }
});

test("错误优先于存量，缺失目录、读取、配置、语法及本地解析异常均失败", (t) => {
  const root = fixture(t, { [`${web}/index.ts`]: 'import "@shiguang/api";' });
  for (const dir of [path.join(root, "missing"), path.join(root, web, "index.ts"), ""]) {
    assert.equal(scanRepository({ root: dir }).exitCode, 2);
  }
  for (const invalid of [
    "const = ;",
    "import './absent';",
    "import '@/absent';",
    Buffer.from([255]),
  ]) {
    put(root, `${web}/broken.ts`, invalid);
    for (const mode of ["check", "report"]) {
      const report = scanRepository({ root, mode });
      assert.equal(report.exitCode, 2);
      assert.equal(report.status, "error");
    }
  }
  put(root, `${web}/broken.ts`, "export {};");
  put(root, "apps/api/tsconfig.json", "{");
  assert.equal(run(root, "--mode", "report").exitCode, 2);
  put(root, "apps/api/tsconfig.json", "{}");
  fs.renameSync(path.join(root, machine), path.join(root, "moved"));
  assert.equal(run(root).exitCode, 2);
  fs.mkdirSync(path.join(root, machine));
  assert.equal(scanRepository({ root }).exitCode, 2);
});
