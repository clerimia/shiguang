import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { analyzeCycles } from "../deps/cycles.mjs";
import { readImports } from "../deps/imports.mjs";
import { boundaryRules, finding } from "../deps/rules.mjs";
import { createResolver, loadWorkspaces } from "../deps/workspaces.mjs";

// 只根据当前源码和配置建图，避免报告同时丢失跨包归属与违规后仍能自洽。
export function verifyDependencies(deps, root, production) {
  const dir = path.resolve(root);
  const { files, workspaces, generated } = loadWorkspaces(dir);
  const resolve = createResolver(dir, workspaces, [...files.keys(), ...generated]);
  requireResult(
    isDeepStrictEqual(
      deps.workspaces,
      workspaces.map(({ dir, production, test }) => ({ dir, production, test })),
    ) && isDeepStrictEqual(deps.generated, generated),
    "依赖扫描范围",
  );

  let edgeIndex = 0;
  const limitations = [];
  const graph = [];
  const violations = [];
  const testViolations = [];
  for (const source of [...files.keys()].sort()) {
    const { workspace, scope, text } = files.get(source);
    // P2-03 对普通 TS 也识别生成头，P2-02 只对声明文件应用这一排除条件。
    requireResult(scope !== "production" || production.has(source), source);
    const parsed = readImports(source, text, workspace.options);
    requireResult(!parsed.errors.length, source);
    for (const declaration of parsed.imports) {
      if (declaration.specifier === undefined) {
        limitations.push(finding("DYNAMIC_UNKNOWN", [{ ...declaration, scope, target: null }]));
        continue;
      }
      const edge = { ...declaration, ...resolve(declaration, workspace), scope };
      requireResult(
        edge.target.trim() && matchesReport(deps.edges[edgeIndex++], edge),
        `${source}:${edge.line}:${edge.column}`,
      );
      const targetScope = files.get(edge.target)?.scope;
      if (scope === "production" && targetScope === "production") graph.push(edge);
      const results = scope === "production" ? violations : testViolations;
      for (const rule of boundaryRules(edge, workspace.dir, targetScope))
        results.push(finding(rule, [edge]));
    }
  }
  requireResult(edgeIndex === deps.edges.length, "依赖声明");
  const cycles = analyzeCycles(graph);
  const expected = { limitations, violations, testViolations, ...cycles };
  for (const [key, items] of Object.entries(expected)) {
    requireResult(matchesReport(deps[key], items), key);
  }
  const blocked = violations.length + testViolations.length + cycles.runtimeCycles.length;
  requireResult(
    deps.status === (blocked ? "violations" : limitations.length ? "incomplete" : "clean"),
    "依赖状态",
  );
}

// JSON 会省略链上值为 undefined 的字段。只转换源码推导的期望值，保留输入中的异常值。
function matchesReport(actual, expected) {
  return (
    isDeepStrictEqual(actual, expected) ||
    isDeepStrictEqual(actual, JSON.parse(JSON.stringify(expected)))
  );
}

function requireResult(valid, message) {
  if (!valid) throw new Error(`检查结果不完整或不一致：${message}`);
}
