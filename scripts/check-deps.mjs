import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { parseArgs } from "node:util";
import { analyzeCycles } from "./deps/cycles.mjs";
import { readImports } from "./deps/imports.mjs";
import { boundaryRules, finding } from "./deps/rules.mjs";
import { createResolver, loadWorkspaces } from "./deps/workspaces.mjs";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));

function scan(root) {
  const { files, workspaces, generated } = loadWorkspaces(root);
  const resolve = createResolver(root, workspaces, [...files.keys(), ...generated]);
  const errors = [];
  const edges = [];
  const violations = [];
  const testViolations = [];
  const limitations = [];
  const graph = [];
  for (const source of [...files.keys()].sort()) {
    const { workspace, scope, text } = files.get(source);
    const parsed = readImports(source, text, workspace.options);
    errors.push(...parsed.errors);
    for (const item of parsed.imports) {
      if (item.specifier === undefined) {
        limitations.push(finding("DYNAMIC_UNKNOWN", [{ ...item, scope, target: null }]));
        continue;
      }
      let resolved;
      try {
        resolved = resolve(item, workspace);
      } catch (error) {
        errors.push({ ...item, message: error.message });
        continue;
      }
      const edge = { ...item, ...resolved, scope };
      edges.push(edge);
      const targetScope = files.get(edge.target)?.scope;
      if (scope === "production" && targetScope === "production") graph.push(edge);
      const bucket = scope === "test" ? testViolations : violations;
      for (const rule of boundaryRules(edge, workspace.dir, targetScope))
        bucket.push(finding(rule, [edge]));
    }
  }
  const cycles = analyzeCycles(graph);
  return {
    workspaces: workspaces.map(({ dir, production, test }) => ({ dir, production, test })),
    generated,
    edges,
    violations,
    testViolations,
    ...cycles,
    limitations,
    errors,
  };
}

function failure(mode, error) {
  return {
    schemaVersion: 1,
    mode,
    status: "error",
    exitCode: 2,
    errors: [{ message: error.message }],
  };
}

export function scanRepository({ root = defaultRoot, mode = "check" } = {}) {
  try {
    if (!["check", "report"].includes(mode) || !root.trim()) throw new Error("无效模式或根目录");
    const result = scan(path.resolve(root));
    const { violations, testViolations, runtimeCycles, errors, limitations } = result;
    const blocked = violations.length + testViolations.length + runtimeCycles.length;
    const status = errors.length
      ? "error"
      : blocked
        ? "violations"
        : limitations.length
          ? "incomplete"
          : "clean";
    const exitCode = errors.length ? 2 : blocked && mode === "check" ? 1 : 0;
    return { schemaVersion: 1, mode, status, exitCode, ...result };
  } catch (error) {
    return failure(mode, error);
  }
}

function formatText(report) {
  const lines = [`check-deps · ${report.mode} · ${report.status}`];
  for (const error of report.errors)
    lines.push(
      `${error.source ?? "扫描"}:${error.line ?? "-"}:${error.column ?? "-"} ${error.message}`,
    );
  if (!report.edges) return lines.join("\n");
  for (const row of report.workspaces)
    lines.push(`${row.dir} 生产 ${row.production} 测试 ${row.test}`);
  lines.push(
    `声明 ${report.edges.length}，排除生成文件 ${report.generated.length}，含类型边的完整图有环分量 ${report.allGroups.length}`,
  );
  for (const [label, items] of [
    ["生产越界", report.violations],
    ["测试越界", report.testViolations],
    ["运行时环", report.runtimeCycles],
    ["依赖类型边闭合的环（复核）", report.typeCycles],
    ["动态目标未知（复核）", report.limitations],
  ]) {
    lines.push(`\n${label} (${items.length})`);
    for (const item of items) {
      const chain = item.chain.map(
        (edge) => `${edge.source}:${edge.line}:${edge.column} [${edge.kind}]`,
      );
      chain.push(item.chain.at(-1).target ?? "?");
      lines.push(`${item.ruleId} ${chain.join(" → ")}  ${item.suggestion}`);
    }
  }
  return lines.join("\n");
}

function main(args) {
  let json = args.includes("json") || args.includes("--format=json");
  let report;
  try {
    const { values } = parseArgs({
      args: args.filter((arg) => arg !== "--"),
      options: {
        root: { type: "string" },
        mode: { type: "string" },
        format: { type: "string", default: "text" },
      },
    });
    if (!["text", "json"].includes(values.format)) throw new Error("--format 仅支持 text 或 json");
    json = values.format === "json";
    report = scanRepository(values);
  } catch (error) {
    report = failure("check", error);
  }
  process.stdout.write(`${json ? JSON.stringify(report) : formatText(report)}\n`);
  process.exitCode = report.exitCode;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main(process.argv.slice(2));
