import { isDeepStrictEqual } from "node:util";
import {
  classifyLineCount,
  COMPLEXITY_DEFINITIONS,
  DEFAULT_WORKSPACES,
  RULES,
  SIZE_THRESHOLDS,
} from "../check-size.mjs";
import { readImports } from "../deps/imports.mjs";
import { loadWorkspaces } from "../deps/workspaces.mjs";
import { analyzeCycles } from "../deps/cycles.mjs";
import { boundaryRules, finding } from "../deps/rules.mjs";
import { edgeFields } from "./registry.mjs";

function requireResult(valid, message) {
  if (!valid) throw new Error(`检查结果不完整或不一致：${message}`);
}

function verifyReports(size, deps, root) {
  for (const [name, report] of [
    ["check-size", size],
    ["check-deps", deps],
  ]) {
    if (report.errors?.length)
      throw new Error(
        `${name} ${report.errors.map((e) => `${e.source ?? e.path ?? ""} ${e.message}`).join("\n")}`,
      );
    requireResult(
      report.mode === "report" && report.exitCode === 0 && Array.isArray(report.errors),
      name,
    );
  }
  requireResult(
    size.schemaVersion === "1.0.0" && size.tool === "check-size" && deps.schemaVersion === 1,
    "版本",
  );
  requireResult(
    isDeepStrictEqual(size.workspaces, DEFAULT_WORKSPACES) &&
      isDeepStrictEqual(size.thresholds, SIZE_THRESHOLDS) &&
      isDeepStrictEqual(size.rules, RULES),
    "范围或档位",
  );
  const production = new Set(size.files.map((f) => f.path));
  const { summary, complexity } = size;
  requireResult(
    production.size === summary.totalFiles &&
      size.files.length === production.size &&
      summary.errorCount === 0 &&
      summary.totalLines === size.files.reduce((sum, f) => sum + f.lines, 0) &&
      size.exclusions.length === summary.exclusionsTotal,
    "生产文件数",
  );
  requireResult(
    complexity?.mode === "report_only" &&
      complexity.hardBlocking === false &&
      isDeepStrictEqual(complexity.definitions, COMPLEXITY_DEFINITIONS) &&
      ["functions", "components", "hooks", "parameters", "nesting", "hotspots"].every(
        (key) => complexity[key],
      ),
    "复杂度",
  );
  for (const file of size.files) {
    const rule = classifyLineCount(file.lines);
    requireResult(
      rule.ruleId === file.ruleId &&
        rule.level === file.level &&
        rule.tier === file.tier &&
        file.path.startsWith(`${file.workspace}/src/`),
      file.path,
    );
  }
  for (const { tier } of Object.values(RULES)) {
    requireResult(
      summary.byTier[tier] === size.files.filter((file) => file.tier === tier).length,
      tier,
    );
  }
  for (const level of ["normal", "warn", "over_limit"]) {
    requireResult(
      summary.byLevel[level] === size.files.filter((file) => file.level === level).length,
      level,
    );
  }
  requireResult(
    size.status ===
      (summary.byLevel.over_limit ? "over_limit" : summary.byLevel.warn ? "warn" : "pass"),
    "规模状态",
  );
  for (const dir of DEFAULT_WORKSPACES) {
    const count = size.files.filter((file) => file.workspace === dir).length;
    requireResult(count > 0 && count === summary.byWorkspace[dir].files, dir);
  }
  for (const key of [
    "edges",
    "generated",
    "violations",
    "testViolations",
    "limitations",
    "runtimeCycles",
    "typeCycles",
    "allGroups",
  ]) {
    requireResult(Array.isArray(deps[key]), key);
  }
  verifyDependencies(deps, root, production);
}

// 从源码独立核对声明清单。只按报告自身重算，会把同时丢失的边和违规当成已经消除。
function verifyDependencies(deps, root, production) {
  const { files, workspaces, generated } = loadWorkspaces(root);
  requireResult(
    isDeepStrictEqual(
      deps.workspaces,
      workspaces.map(({ dir, production, test }) => ({ dir, production, test })),
    ) && isDeepStrictEqual(deps.generated, generated),
    "依赖扫描范围",
  );
  let edgeIndex = 0;
  const limitations = [];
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
      const edge = deps.edges[edgeIndex++];
      requireResult(
        edge &&
          typeof edge.target === "string" &&
          edge.resolution &&
          Object.keys(declaration).every((key) => edge[key] === declaration[key]),
        source,
      );
    }
  }
  requireResult(
    edgeIndex === deps.edges.length && isDeepStrictEqual(deps.limitations, limitations),
    "依赖声明",
  );
  const graph = [];
  const violations = [];
  const testViolations = [];
  for (const edge of deps.edges) {
    const { workspace, scope } = files.get(edge.source);
    requireResult(edge.scope === scope, edge.source);
    const target = files.get(edge.target)?.scope;
    if (scope === "production" && target === "production") graph.push(edge);
    const results = scope === "production" ? violations : testViolations;
    for (const rule of boundaryRules(edge, workspace.dir, target))
      results.push(finding(rule, [edge]));
  }
  const cycles = analyzeCycles(graph);
  for (const [key, expected] of Object.entries({ violations, testViolations, ...cycles })) {
    requireResult(isDeepStrictEqual(deps[key], expected), key);
  }
  const blocked = violations.length + testViolations.length + cycles.runtimeCycles.length;
  requireResult(
    deps.status === (blocked ? "violations" : deps.limitations.length ? "incomplete" : "clean"),
    "依赖状态",
  );
}

function identity(edge) {
  return Object.fromEntries(edgeFields.map((key) => [key, edge[key]]));
}

export function collect(size, deps, root) {
  verifyReports(size, deps, root);
  const findings = [];
  const warnings = [];
  for (const file of size.files) {
    const { ruleId, lines, path, level, suggestedAction } = file;
    const result = { ruleId, object: path, lines, suggestion: suggestedAction };
    if (level === "over_limit") findings.push(result);
    if (level === "warn") warnings.push(result);
  }
  for (const { ruleId, chain, line, column, suggestion } of [
    ...deps.violations,
    ...deps.testViolations,
  ]) {
    findings.push({ ruleId, object: identity(chain[0]), line, column, suggestion });
  }
  for (const { ruleId, members, chain, suggestion } of deps.runtimeCycles) {
    // 代表路径可能随声明重排而改变。分量内每条运行时边都在某个环上。
    const group = new Set(members);
    const edges = deps.edges
      .filter(
        (edge) =>
          edge.scope === "production" &&
          edge.kind !== "type" &&
          group.has(edge.source) &&
          group.has(edge.target),
      )
      .map(identity);
    findings.push({ ruleId, object: { edges }, members, chain, suggestion });
  }
  return {
    findings,
    warnings,
    complexity: size.complexity,
    typeCycles: deps.typeCycles,
    limitations: deps.limitations,
  };
}
