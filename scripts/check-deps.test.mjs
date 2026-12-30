import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { Buffer } from "node:buffer";
import ts from "typescript";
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

function assertReportMatchesCheck(root, check) {
  assert.deepEqual(run(root, "--mode", "report"), { ...check, mode: "report", exitCode: 0 });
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
  const consumer = `${machine}/consumer.ts`;
  const caller = `${web}/caller.ts`;
  const other = `${shared}/other.ts`;
  const entry = `${shared}/index.ts`;
  assert.deepEqual(details(violations), [
    ["MACHINE_SHARED_RUNTIME", consumer, entry, "mixed"],
    ["PACKAGE_PRIVATE", consumer, entry, "runtime"],
    ["MACHINE_SHARED_RUNTIME", consumer, entry, "runtime"],
    ["PACKAGE_PRIVATE", caller, `${shared}/contracts.ts`, "type"],
    ["PACKAGE_PRIVATE", caller, entry, "runtime"],
    ["APP_TO_APP", caller, `${api}/index.ts`, "runtime"],
    ["PACKAGE_PRIVATE", caller, `${api}/index.ts`, "runtime"],
    ["APP_TO_APP", caller, `${api}/index.ts`, "runtime"],
    ["SHARED_TO_APP", other, `${web}/index.ts`, "runtime"],
    ["PACKAGE_PRIVATE", other, `${web}/index.ts`, "runtime"],
    ["SHARED_TO_APP", other, `${web}/index.ts`, "runtime"],
  ]);
  assert.deepEqual(hits(violations, "PACKAGE_PRIVATE"), [
    "../../../packages/shared/src/index.js",
    "@shiguang/shared/src/contracts",
    "../../../packages/shared/src/index",
    "../../api/src/index",
    "../../../apps/web/src/index",
  ]);
  assert.deepEqual(details(testViolations), [
    [
      "PACKAGE_PRIVATE",
      "apps/machine/test/protocol-p1.test.ts",
      `${shared}/contracts.ts`,
      "runtime",
    ],
  ]);
  assert.deepEqual(run(root, "--mode=report"), { ...report, mode: "report", exitCode: 0 });
  assert.deepEqual(run(root), report);
});

test("私有子路径即使没有可解析实现也不当成外部依赖", (t) => {
  const root = fixture(t, { [`${web}/caller.ts`]: 'import "@shiguang/shared/not-exported";' });
  assert.deepEqual(hits(scan(root).violations, "PACKAGE_PRIVATE"), [
    "@shiguang/shared/not-exported",
  ]);
});

test("与包名或公开子路径重名的 paths 优先，未命中别名时才走公开出口", (t) => {
  const source = `${web}/use.ts`;
  const root = fixture(t, {
    "apps/web/tsconfig.json": JSON.stringify({
      compilerOptions: {
        moduleResolution: "Bundler",
        paths: {
          "@shiguang/shared": ["./missing.ts", "../../packages/shared/src/private.ts"],
          "@shiguang/shared/*": ["../../packages/shared/src/internal/*"],
        },
      },
    }),
    [source]:
      'export { value } from "@shiguang/shared"; export type { Item } from "@shiguang/shared/chat";',
    [`${shared}/private.ts`]: "export const value = 1;",
    [`${shared}/internal/chat.ts`]: "export type Item = string;",
  });
  const report = scan(root);
  assert.equal(report.exitCode, 1);
  assert.deepEqual(details(report.violations), [
    ["PACKAGE_PRIVATE", source, `${shared}/private.ts`, "runtime"],
    ["PACKAGE_PRIVATE", source, `${shared}/internal/chat.ts`, "type"],
  ]);
  assert.deepEqual(
    report.edges.map((edge) => edge.resolution),
    ["alias", "alias"],
  );
  put(
    root,
    "apps/web/tsconfig.json",
    JSON.stringify({
      compilerOptions: { moduleResolution: "Bundler", paths: { "@shiguang/*": ["./missing/*"] } },
    }),
  );
  const fallback = scan(root);
  assert.equal(fallback.exitCode, 0);
  assert.deepEqual(
    fallback.edges.map((edge) => [edge.target, edge.resolution]),
    [
      [`${shared}/index.ts`, "public"],
      [`${shared}/contracts.ts`, "public"],
    ],
  );
});

test("公开出口不借用同名 TSX 或目录入口，保留合法 JS 扩展名映射", (t) => {
  const source = `${machine}/use.ts`;
  const root = fixture(t, {
    "apps/machine/package.json": JSON.stringify({
      name: "@shiguang/machine",
      type: "module",
      exports: { ".": "./src/target.ts", "./sub": "./src/missing.js", "./ok": "./src/ok.js" },
    }),
    [source]:
      'import "@shiguang/machine"; import "@shiguang/machine/sub"; import "@shiguang/machine/ok";',
    [`${machine}/target.tsx`]: "export {};",
    [`${machine}/missing.js/index.ts`]: "export {};",
    [`${machine}/ok.ts`]: "export {};",
  });
  for (const mode of ["check", "report"]) {
    const result = run(root, "--mode", mode);
    assert.equal(result.exitCode, 2);
    assert.equal(result.status, "error");
    assert.deepEqual(
      result.errors.map((e) => e.specifier),
      ["@shiguang/machine", "@shiguang/machine/sub"],
    );
    assert.deepEqual(
      result.edges.map((e) => e.target),
      [`${machine}/ok.ts`],
    );
  }
});

test("类型导入、重导出和 import 类型表达式遵守显式 resolution-mode 并报告类型环", (t) => {
  const source = `${machine}/use.ts`;
  const esm = `${machine}/esm.ts`;
  const cjs = `${machine}/cjs.ts`;
  const root = fixture(t, {
    "apps/machine/package.json": JSON.stringify({
      name: "@shiguang/machine",
      type: "module",
      exports: { ".": { import: "./src/esm.ts", require: "./src/cjs.ts" } },
    }),
    [esm]: "export type T = string;",
    [cjs]: 'import type { Key } from "./use.js"; export type T = Key;',
  });
  for (const mode of ["import", "require"]) {
    const attributes = `{ "resolution-mode": "${mode}" }`;
    put(
      root,
      source,
      `import type { T } from "@shiguang/machine" with ${attributes};
      export type { T as Reexport } from "@shiguang/machine" with ${attributes};
      export type Alias = import("@shiguang/machine", { with: ${attributes} }).T;
      export type Key = number; export type Used = T;`,
    );
    const report = scan(root);
    const target = mode === "require" ? cjs : esm;
    assert.deepEqual(
      report.edges
        .filter((e) => e.source === source)
        .map((e) => [e.syntax, e.kind, e.resolutionMode, e.target]),
      [
        ["import", "type", mode, target],
        ["export", "type", mode, target],
        ["import-type", "type", mode, target],
      ],
    );
    assert.deepEqual(
      report.typeCycles.map((c) => c.members),
      mode === "require" ? [[cjs, source]] : [],
    );
    assert.deepEqual(report.runtimeCycles, []);
    assert.equal(report.exitCode, 0);
  }
});

test("NodeNext 选 node，Bundler 选 default，类型声明不遮住 import 的运行时环", (t) => {
  const entry = `${shared}/index.ts`;
  const impl = `${shared}/runtime.ts`;
  const declaration = `${shared}/api.d.ts`;
  const root = fixture(t, {
    "packages/shared/package.json": JSON.stringify({
      name: "@shiguang/shared",
      type: "module",
      exports: {
        ".": { types: "./src/api.d.ts", import: "./src/runtime.js", default: "./src/fallback.ts" },
        "./env": { node: "./src/node.ts", default: "./src/fallback.ts" },
      },
    }),
    [entry]:
      'import type { T } from "@shiguang/shared"; export { type T, value } from "@shiguang/shared";',
    [impl]: 'import "./index"; export const value = 1;',
    [declaration]: "export type T = string;",
    [`${shared}/node.ts`]: "export {};",
    [`${shared}/fallback.ts`]: "export {};",
    [`${machine}/index.ts`]: 'import "@shiguang/shared/env";',
    [`${web}/index.ts`]: 'import "@shiguang/shared/env"; import { value } from "@shiguang/shared";',
  });
  const report = scan(root);
  assert.deepEqual(
    report.edges.map((e) => [e.source, e.target, e.kind]),
    [
      [`${machine}/index.ts`, `${shared}/node.ts`, "runtime"],
      [`${web}/index.ts`, `${shared}/fallback.ts`, "runtime"],
      [`${web}/index.ts`, impl, "runtime"],
      [entry, declaration, "type"],
      [entry, impl, "mixed"],
      [impl, entry, "runtime"],
    ],
  );
  assert.deepEqual(details(report.runtimeCycles), [["CYCLE_RUNTIME", entry, impl, "mixed"]]);
  assert.deepEqual(
    report.runtimeCycles[0].chain.map((e) => e.target),
    [impl, entry],
  );
});

test("NodeNext 的 CommonJS 文件按实际加载方式区分静态与动态自引用", (t) => {
  const source = `${machine}/caller.ts`;
  const requireTarget = `${machine}/require.ts`;
  const importTarget = `${machine}/import.ts`;
  const root = fixture(t, {
    "apps/machine/package.json": JSON.stringify({
      name: "@shiguang/machine",
      type: "commonjs",
      exports: { ".": { import: "./src/import.js", require: "./src/require.js" } },
    }),
    "apps/machine/tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext" } }),
    [source]: 'import "@shiguang/machine"; import("@shiguang/machine");',
    [requireTarget]: 'import "./caller.js";',
    [importTarget]: "export {};",
  });
  const program = ts.createProgram([path.join(root, source)], {
    module: ts.ModuleKind.NodeNext,
    types: [],
    skipLibCheck: true,
  });
  let output;
  program.emit(undefined, (file, text) => {
    if (path.basename(file) === "caller.js") output = text;
  });
  assert.match(output, /require\("@shiguang\/machine"\)/);
  assert.match(output, /import\("@shiguang\/machine"\)/);
  const check = run(root);
  assert.deepEqual(
    check.edges.filter((e) => e.source === source).map((e) => [e.syntax, e.target]),
    [
      ["side-effect", requireTarget],
      ["dynamic", importTarget],
    ],
  );
  assert.equal(check.exitCode, 1);
  assert.deepEqual(details(check.runtimeCycles), [
    ["CYCLE_RUNTIME", source, requireTarget, "runtime"],
  ]);
  assertReportMatchesCheck(root, check);
});

test("只声明 module NodeNext 时也按最近的包范围选择 node 下的条件导出", (t) => {
  const source = `${machine}/nested/use.ts`;
  const root = fixture(t, {
    "apps/machine/tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext" } }),
    [`${machine}/nested/package.json`]: JSON.stringify({ type: "commonjs" }),
    "packages/shared/package.json": JSON.stringify({
      name: "@shiguang/shared",
      exports: {
        node: { import: "./src/import.ts", require: "./src/require.ts" },
        default: "./src/index.ts",
      },
    }),
    [`${shared}/import.ts`]: "export {};",
    [`${shared}/require.ts`]: "export {};",
    [source]: `import "@shiguang/shared";
      import type { T } from "@shiguang/shared" with { "resolution-mode": "import" };`,
  });
  const report = scan(root);
  assert.deepEqual(
    report.edges.map((e) => [e.kind, e.target]),
    [
      ["runtime", `${shared}/require.ts`],
      ["type", `${shared}/import.ts`],
    ],
  );
  assert.deepEqual(details(report.violations), [
    ["MACHINE_SHARED_RUNTIME", source, `${shared}/require.ts`, "runtime"],
  ]);
});

test("Bundler 不因工程根目录位于 node_modules 内而改选 node 条件", (t) => {
  const root = fixture(t, {
    "packages/shared/package.json": JSON.stringify({
      name: "@shiguang/shared",
      exports: { node: "./src/node.ts", default: "./src/index.ts" },
    }),
    [`${shared}/node.ts`]: "export {};",
    [`${web}/index.ts`]: 'import "@shiguang/shared";',
  });
  const expected = scan(root);
  assert.deepEqual(
    expected.edges.map((edge) => edge.target),
    [`${shared}/index.ts`],
  );
  const nested = path.join(root, "node_modules", "repo");
  for (const dir of ["apps", "packages"]) {
    fs.cpSync(path.join(root, dir), path.join(nested, dir), { recursive: true });
  }
  assert.deepEqual(scan(nested), expected);
});

test("NodeNext 不把损坏的嵌套包配置当成 CommonJS 放行", (t) => {
  const source = `${machine}/nested/use.ts`;
  const manifest = `${machine}/nested/package.json`;
  const root = fixture(t, {
    [manifest]: "{",
    [source]: 'import "@shiguang/machine";',
  });
  for (const mode of ["check", "report"]) {
    const result = run(root, "--mode", mode);
    assert.equal(result.status, "error");
    assert.equal(result.exitCode, 2);
    assert.equal(result.errors[0].source, source);
    assert.ok(result.errors[0].message.includes(manifest));
    assert.deepEqual(result.edges, []);
  }
});

test("已选中的运行时公开分支损坏时不能借用 default 或 types", (t) => {
  const root = fixture(t, {
    "packages/shared/package.json": JSON.stringify({
      name: "@shiguang/shared",
      exports: {
        ".": { types: "./src/contracts.ts", import: "./src/broken.ts", default: "./src/index.ts" },
      },
    }),
    [`${web}/index.ts`]: 'import "@shiguang/shared";',
  });
  for (const mode of ["check", "report"]) assert.equal(scanRepository({ root, mode }).exitCode, 2);
});

test("本包未公开自引用和损坏的公开入口独立报错，不回退同名源码", (t) => {
  const source = `${web}/caller.ts`;
  const root = fixture(t, {
    "packages/shared/package.json": JSON.stringify({
      name: "@shiguang/shared",
      exports: { ".": "./src/gone.ts", "./chat": "./src/missing.ts" },
    }),
    [`${shared}/chat.ts`]: "export {};",
  });
  for (const specifier of [
    "@shiguang/web/not-found",
    "@shiguang/shared",
    "@shiguang/shared/chat",
  ]) {
    put(root, source, `import "${specifier}";`);
    for (const mode of ["check", "report"]) {
      const result = run(root, "--mode", mode);
      assert.equal(result.exitCode, 2, specifier);
      assert.equal(result.status, "error");
      assert.deepEqual(
        result.errors.map((e) => [e.source, e.specifier]),
        [[source, specifier]],
      );
      assert.deepEqual(result.edges, []);
    }
  }
});

test("Task 迁移期间新旧同域互访，其他领域和 Controller 仍不能直连仓储", (t) => {
  const repo = `${api}/domains/task/task.repo.ts`;
  const old = `${api}/durable/task-scheduler.ts`;
  const other = `${api}/domains/moment/moment.service.ts`;
  const controller = `${api}/domains/task/task.controller.ts`;
  const hub = `${api}/durable/user-hub.ts`;
  const root = fixture(t, {
    [repo]: "export {};",
    [old]: 'import "../domains/task/task.repo";',
    [hub]: 'import "../domains/task/task.repo";',
    [other]: 'import "../task/task.repo";',
    [controller]: 'import "./task.repo";',
    [`${api}/domains/task/task.service.ts`]: 'import "../../durable/repos/tasks";',
    [`${api}/durable/repos/tasks.ts`]: "export {};",
  });
  const report = scan(root);
  assert.deepEqual(
    report.edges.filter((e) => e.target === repo).map((e) => e.source),
    [other, controller, old, hub],
  );
  assert.deepEqual(details(report.violations), [
    ["DOMAIN_PRIVATE", other, repo, "runtime"],
    ["API_PRIVATE_REPO", other, repo, "runtime"],
    ["API_PRIVATE_REPO", controller, repo, "runtime"],
  ]);
});

test("页面可调用 Chat 公开操作，引用草稿不反向引用页面，通用 UI 与原语不绑定业务和路由", (t) => {
  const handoff = `${web}/features/chat/handoff.ts`;
  const page = `${web}/pages/ChatPage.tsx`;
  const caller = `${web}/features/moment/MomentPage.tsx`;
  const primitive = `${web}/primitives/select.ts`;
  const ui = `${web}/components/ui/button.tsx`;
  const root = fixture(t, {
    [handoff]: 'import "@/pages/ChatPage";',
    [page]: "export {};",
    [caller]: 'import "@/features/chat/handoff";',
    [primitive]: 'import "@/features/chat/handoff"; import "react-router";',
    [ui]: 'import "react-router-dom";',
  });
  const report = scan(root);
  assert.deepEqual(
    report.edges.filter((e) => e.source === caller).map((e) => e.target),
    [handoff],
  );
  assert.deepEqual(report.runtimeCycles, []);
  assert.deepEqual(details(report.violations), [
    ["WEB_UI_BUSINESS", ui, "react-router-dom", "runtime"],
    ["WEB_TO_PAGE", handoff, page, "runtime"],
    ["WEB_UI_BUSINESS", primitive, handoff, "runtime"],
    ["WEB_UI_BUSINESS", primitive, "react-router", "runtime"],
  ]);
});

test("Web 登记的 Chat 公开操作不放行其他 workspace 的同名私有模块", (t) => {
  const caller = "features/moment/use.ts";
  const target = "features/chat/handoff.ts";
  const root = fixture(t);
  for (const src of [web, api, machine, shared]) {
    put(root, `${src}/${caller}`, 'import "../chat/handoff.js";');
    put(root, `${src}/${target}`, "export {};");
  }
  const report = scan(root);
  assert.deepEqual(
    details(report.violations),
    [api, machine, shared].map((src) => [
      "DOMAIN_PRIVATE",
      `${src}/${caller}`,
      `${src}/${target}`,
      "runtime",
    ]),
  );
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
  const memory = `${api}/durable/repos/memory.ts`;
  const chat = `${api}/domains/chat/chat.service.ts`;
  const moment = `${api}/domains/moment/moment.repo.ts`;
  const route = `${api}/http/routes/memory.ts`;
  const recovery = `${api}/services/recovery.ts`;
  const policy = `${api}/agent/policy.ts`;
  const page = `${web}/pages/ChatPage.tsx`;
  const button = `${web}/components/ui/button.tsx`;
  const handoff = `${web}/lib/handoff.ts`;
  const helpers = `${web}/lib/stream-helpers.ts`;
  assert.deepEqual(details(violations), [
    ["API_PRIVATE_REPO", `${api}/agent/extensions/tool.ts`, memory, "mixed"],
    ["DOMAIN_PRIVATE", chat, moment, "runtime"],
    ["API_PRIVATE_REPO", chat, moment, "runtime"],
    ["API_PRIVATE_REPO", `${api}/durable/neighbor.ts`, memory, "runtime"],
    ["API_REPO_UPWARD", memory, `${api}/services/profile.ts`, "runtime"],
    ["API_REPO_UPWARD", memory, `${api}/durable/moment-lifecycle.ts`, "runtime"],
    ["API_HTTP_AGENT", route, policy, "runtime"],
    ["API_PRIVATE_REPO", route, memory, "runtime"],
    ["API_SERVICE_DURABLE", recovery, `${api}/durable/schema.ts`, "runtime"],
    ["API_SERVICE_AGENT", recovery, policy, "runtime"],
    ["WEB_TO_PAGE", `${web}/components/Neighbor.tsx`, page, "runtime"],
    ["WEB_UI_BUSINESS", button, handoff, "runtime"],
    ["WEB_TO_PAGE", button, page, "runtime"],
    [
      "DOMAIN_PRIVATE",
      `${web}/features/moment/model.ts`,
      `${web}/features/chat/internal.ts`,
      "type",
    ],
    ["WEB_TO_PAGE", handoff, page, "runtime"],
    ["WEB_RULE_REACT", helpers, "react", "runtime"],
    ["WEB_RULE_REACT", helpers, "react-router-dom", "runtime"],
  ]);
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

test("动态导入穿透可擦除的类型标注，保留运行时环与真正未知的目标", (t) => {
  const a = `${machine}/a.ts`;
  const b = `${machine}/b.ts`;
  const root = fixture(t, {
    [a]: `import("./b.js" satisfies string);
      import(<string>"@shiguang/shared");
      declare const name: string | undefined;
      import(name!);`,
    [b]: `import(("./" + "a.js")!);`,
  });
  const check = run(root);
  assert.equal(check.exitCode, 1);
  assert.deepEqual(details(check.violations), [
    ["MACHINE_SHARED_RUNTIME", a, `${shared}/index.ts`, "runtime"],
  ]);
  assert.deepEqual(
    check.runtimeCycles[0].chain.map((e) => [e.source, e.target]),
    [
      [a, b],
      [b, a],
    ],
  );
  assert.deepEqual(
    check.limitations.map((e) => [e.ruleId, e.source, e.line]),
    [["DYNAMIC_UNKNOWN", a, 4]],
  );
  assertReportMatchesCheck(root, check);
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

function verbatimMachine(root) {
  put(
    root,
    "apps/machine/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        verbatimModuleSyntax: true,
      },
    }),
  );
}

function details(items) {
  return items.map(({ ruleId, source, target, kind }) => [ruleId, source, target, kind]);
}

test("NodeNext 产物保留行内类型加载，孤立运行时环在检查与报告中有相同证据", (t) => {
  const a = `${machine}/a.ts`;
  const b = `${machine}/b.ts`;
  const root = fixture(t, {
    [a]: `export type A = string; import { type B } from './b.js';`,
    [b]: `export type B = string; export { type A } from './a.js';`,
  });
  verbatimMachine(root);
  const program = ts.createProgram([path.join(root, a), path.join(root, b)], {
    module: ts.ModuleKind.NodeNext,
    verbatimModuleSyntax: true,
    types: [],
    skipLibCheck: true,
  });
  const output = new Map();
  program.emit(undefined, (name, text) => output.set(path.basename(name), text));
  assert.match(output.get("a.js"), /import \{\} from ['"]\.\/b\.js['"]/);
  assert.match(output.get("b.js"), /export \{\} from ['"]\.\/a\.js['"]/);
  const check = run(root);
  assert.equal(check.exitCode, 1);
  assert.deepEqual(check.violations, []);
  assert.deepEqual(check.typeCycles, []);
  assert.deepEqual(details(check.runtimeCycles), [["CYCLE_RUNTIME", a, b, "mixed"]]);
  assert.deepEqual(
    check.runtimeCycles[0].chain.map((e) => [e.source, e.target, e.kind]),
    [
      [a, b, "mixed"],
      [b, a, "mixed"],
    ],
  );
  assertReportMatchesCheck(root, check);
});

test("Machine 独立限制与编译加载一致，整句 type 不加载 Shared", (t) => {
  const source = `${machine}/consumer.ts`;
  const root = fixture(t);
  verbatimMachine(root);
  for (const [statement, kind] of [
    ["import type { T }", "type"],
    ["export type { T }", "type"],
    ["import { type T }", "mixed"],
    ["export { type T }", "mixed"],
    ["import { type T, value }", "mixed"],
    ["export { type T, value }", "mixed"],
  ]) {
    const code = `${statement} from "@shiguang/shared";`;
    const js = ts.transpileModule(code, {
      fileName: "consumer.mts",
      compilerOptions: { module: ts.ModuleKind.NodeNext, verbatimModuleSyntax: true },
    }).outputText;
    assert.equal(js.includes("@shiguang/shared"), kind !== "type", statement);
    put(root, source, code);
    const result = scan(root);
    assert.equal(result.exitCode, kind === "type" ? 0 : 1, statement);
    assert.deepEqual(
      details(result.violations),
      kind === "type" ? [] : [["MACHINE_SHARED_RUNTIME", source, `${shared}/index.ts`, kind]],
    );
  }
});

test("手写声明互引只在完整图闭合", (t) => {
  const a = `${web}/a.d.ts`;
  const b = `${web}/b.d.ts`;
  const report = scan(fixture(t, { [a]: 'export * from "./b";', [b]: 'import "./a";' }));
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.runtimeCycles, []);
  assert.deepEqual(details(report.typeCycles), [["CYCLE_TYPE", a, b, "type"]]);
  assert.deepEqual(
    report.typeCycles[0].chain.map((e) => [e.source, e.target, e.kind]),
    [
      [a, b, "type"],
      [b, a, "type"],
    ],
  );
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

test("大小写不一致的路径必须报错，避免静默漏掉环和越层", (t) => {
  const source = `${web}/lib/logic.ts`;
  const page = `${web}/pages/ChatPage.tsx`;
  const root = fixture(t, {
    [source]: 'import "@/Pages/chatPage";',
    [page]: 'import "@/lib/logic";',
  });
  const result = scanRepository({ root, mode: "report" });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(
    result.errors.map((e) => [e.source, e.specifier]),
    [[source, "@/Pages/chatPage"]],
  );
  put(root, source, 'import "@/pages/ChatPage";');
  const corrected = scan(root);
  assert.deepEqual(details(corrected.violations), [["WEB_TO_PAGE", source, page, "runtime"]]);
  assert.deepEqual(details(corrected.runtimeCycles), [["CYCLE_RUNTIME", source, page, "runtime"]]);
});

test("生成目录优先于测试分类，跨包入边仍保留", (t) => {
  const target = `${api}/generated/example.test.ts`;
  const nested = `${api}/generated/test/helper.ts`;
  const generatedDeclaration = "apps/api/test/worker-configuration.d.ts";
  const source = "apps/machine/test/check.ts";
  const report = scan(
    fixture(t, {
      [target]: 'import "@shiguang/web";',
      [nested]: 'import "@shiguang/machine";',
      [generatedDeclaration]: 'import "@shiguang/web";',
      [source]: 'import "../../api/src/generated/example.test.js";',
    }),
  );
  assert.deepEqual(report.generated, [target, nested, generatedDeclaration]);
  assert.deepEqual(
    report.edges.map((e) => [e.source, e.target]),
    [[source, target]],
  );
  assert.equal(report.workspaces.find((w) => w.dir === "apps/api").test, 0);
  assert.deepEqual(details(report.testViolations), [
    ["PACKAGE_PRIVATE", source, target, "runtime"],
    ["APP_TO_APP", source, target, "runtime"],
  ]);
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
