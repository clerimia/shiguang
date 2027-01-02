import process from "node:process";
import { parseArgs } from "node:util";
import { scanRepository as scanSize } from "./check-size.mjs";
import { scanRepository as scanDeps } from "./check-deps.mjs";
import { readRegistries } from "./baseline/registry.mjs";
import { collect } from "./baseline/reports.mjs";
import { compare } from "./baseline/compare.mjs";

function check({ base, phase }) {
  const { trusted, candidate } = readRegistries(base);
  const size = scanSize({ rootDir: process.cwd(), mode: "report" });
  const deps = scanDeps({ root: process.cwd(), mode: "report" });
  const { findings, ...report } = collect(size, deps, process.cwd());
  return {
    base,
    source: trusted.source,
    phase,
    workspaces: deps.workspaces,
    ...report,
    ...compare(trusted, candidate, findings, phase),
  };
}

function describe(item) {
  if (typeof item === "string") return item;
  const { ruleId, object, lines, line, column, suggestion, previous, approval } = item;
  const edge = (row) =>
    `${row.source}${row.line ? `:${row.line}:${row.column}` : ""} [${row.kind}/${row.syntax}] → ${row.target ?? "?"}`;
  let location;
  if (typeof object === "string") location = `${object}${lines ? ` (${lines} 行)` : ""}`;
  else if (item.chain || object.edges)
    location = (object?.edges ?? item.chain).map(edge).join(" / ");
  else location = `${object.scope} ${edge({ ...object, line, column })}`;
  const change = previous && previous !== ruleId ? `${previous} → ` : "";
  return `${change}${ruleId} ${location} ${approval ?? suggestion ?? ""}`.trim();
}

function formatText(result) {
  if (result.exitCode === 2) return `检查异常\n${result.errors.join("\n")}`;
  const lines = [`可信提交 ${result.base} · 采集 ${result.source} · 退出 ${result.exitCode}`];
  for (const [label, rows] of [
    ["保留", result.retained],
    ["消除", result.removed],
    ["新增", result.added],
    ["恶化", result.worsened],
    ["有效例外", result.exceptions],
    ["回收例外", result.retiredExceptions],
    ["规模提醒", result.warnings],
    ["类型环复核", result.typeCycles],
    ["动态目标复核", result.limitations],
    ["异常", result.errors],
  ]) {
    lines.push(`\n${label} (${rows.length})`, ...rows.map(describe));
  }
  const { functions, components, hooks, parameters, nesting } = result.complexity;
  lines.push(
    `\nAST（仅报告）${JSON.stringify({ functions, components, hooks, parameters, nesting })}`,
  );
  return lines.join("\n");
}

const args = process.argv.slice(2).filter((arg) => arg !== "--");
let json = args.includes("json") || args.includes("--format=json");
let result;
try {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      base: { type: "string" },
      phase: { type: "string" },
      format: { type: "string", default: "text" },
    },
  });
  if (new Set(tokens.map((token) => token.name)).size !== tokens.length)
    throw new Error("参数不可重复");
  if (!["text", "json"].includes(values.format)) throw new Error("--format 仅支持 text 或 json");
  json = values.format === "json";
  result = check(values);
} catch (error) {
  result = { exitCode: 2, errors: [error.message] };
}
process.stdout.write(`${json ? JSON.stringify(result) : formatText(result)}\n`);
process.exitCode = result.exitCode;
