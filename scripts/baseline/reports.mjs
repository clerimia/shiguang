import { isDeepStrictEqual } from "node:util";
import { classifyLineCount, DEFAULT_WORKSPACES, SIZE_THRESHOLDS } from "../check-size.mjs";
import { analyzeCycles } from "../deps/cycles.mjs";
import { boundaryRules, finding } from "../deps/rules.mjs";

function requireResult(valid, message) {
  if (!valid) throw new Error(`检查结果不完整或不一致：${message}`);
}

function verifyReports(size, deps) {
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
      isDeepStrictEqual(size.thresholds, SIZE_THRESHOLDS),
    "范围或档位",
  );
  const production = new Set(size.files.map((f) => f.path));
  const { summary, complexity } = size;
  requireResult(
    production.size === summary.totalFiles &&
      size.files.length === production.size &&
      summary.errorCount === 0 &&
      size.exclusions.length === summary.exclusionsTotal,
    "生产文件数",
  );
  requireResult(
    complexity?.mode === "report_only" &&
      complexity.hardBlocking === false &&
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
    requireResult(
      count > 0 &&
        count === summary.byWorkspace[dir].files &&
        count === deps.workspaces.find((ws) => ws.dir === dir)?.production,
      dir,
    );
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
  // 报告模式有违规仍会退出 0。用完整边表和上游规则交叉核对，避免局部缺失被认作治理完成。
  const tests = new Set(
    size.exclusions
      .filter((f) => f.category === "test" && !deps.generated.includes(f.path))
      .map((f) => f.path),
  );
  const graph = [];
  const violations = [];
  const testViolations = [];
  for (const edge of deps.edges) {
    const workspace = deps.workspaces.find(({ dir }) => edge.source.startsWith(`${dir}/`));
    const scope = production.has(edge.source)
      ? "production"
      : tests.has(edge.source)
        ? "test"
        : undefined;
    requireResult(workspace && scope && edge.scope === scope, edge.source);
    const target = production.has(edge.target)
      ? "production"
      : tests.has(edge.target)
        ? "test"
        : undefined;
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

function identity({ source, target, scope, kind, syntax }) {
  return { source, target, scope, kind, syntax };
}

export function collect(size, deps) {
  verifyReports(size, deps);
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
