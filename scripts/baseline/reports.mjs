import { edgeFields } from "./registry.mjs";
import { verifyDependencies } from "./verify-dependencies.mjs";
import { verifySize } from "./verify-size.mjs";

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
  const production = verifySize(size, root);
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
