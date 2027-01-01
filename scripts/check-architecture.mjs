import { spawnSync } from "node:child_process";
import { log } from "node:console";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { parseArgs } from "node:util";

// 比较器及其依赖随此脚本从可信目录加载，工作目录始终是候选树。
const cli = fileURLToPath(new URL("./check-baseline.mjs", import.meta.url));
function compare() {
  const {
    values: { base, phase },
  } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: { base: { type: "string" }, phase: { type: "string" } },
  });
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error();
  const args = [cli, "--format", "json", "--base", base];
  if (phase !== undefined) args.push("--phase", phase);
  const child = spawnSync(process.execPath, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const report = JSON.parse(child.stdout);
  if (
    child.status !== report.exitCode ||
    ![0, 1].includes(child.status) ||
    report.base !== base ||
    report.phase !== phase
  )
    throw new Error();
  const fields = [
    "workspaces",
    "added",
    "worsened",
    "retained",
    "removed",
    "warnings",
    "typeCycles",
    "limitations",
    "errors",
    "exceptions",
    "retiredExceptions",
  ];
  const metrics = [
    "definitions",
    "functions",
    "components",
    "hooks",
    "parameters",
    "nesting",
    "hotspots",
  ];
  if (
    !fields.every((key) => Array.isArray(report[key])) ||
    !/^[a-f0-9]{40}$/.test(report.source) ||
    report.complexity?.mode !== "report_only" ||
    report.complexity.hardBlocking !== false ||
    !metrics.every((key) => Object.keys(report.complexity[key]).length > 0)
  )
    throw new Error();
  for (const dir of ["apps/api", "apps/web", "apps/machine", "packages/shared"]) {
    const rows = report.workspaces.filter((row) => row.dir === dir);
    if (
      rows.length !== 1 ||
      !Number.isInteger(rows[0].production) ||
      rows[0].production < 1 ||
      !Number.isInteger(rows[0].test) ||
      rows[0].test < 0
    )
      throw new Error();
  }
  const { added, worsened, retained, removed, errors, warnings, typeCycles, limitations } = report;
  log(
    `可信提交 ${base} · 保留 ${retained.length} · 消除 ${removed.length} · 新增 ${added.length} · 恶化 ${worsened.length}`,
  );
  log(`规模提醒 ${warnings.length} · 类型环 ${typeCycles.length} · 动态目标 ${limitations.length}`);
  for (const { ruleId, object, lines, line, column, suggestion } of [...added, ...worsened]) {
    const location =
      typeof object === "string"
        ? `${object} (${lines} 行)`
        : (object.edges ?? [object])
            .map((edge) => `${edge.source}${line ? `:${line}:${column}` : ""} → ${edge.target}`)
            .join(" / ");
    log(`${ruleId} ${JSON.stringify(location)} ${suggestion}`);
  }
  // 原始错误可能含候选登记正文、源码或本机路径，公开日志只显示类别。
  if (errors.length)
    log(`基线或例外登记不一致（${errors.length} 项），请在本地运行 check:baseline 复核。`);
  return child.status || errors.length || added.length || worsened.length ? 1 : 0;
}

try {
  process.exitCode = compare();
} catch {
  log(
    "无法验证架构报告，请核对可信提交、完整历史、登记、阶段和扫描输入。用 check:baseline 在本地复核。",
  );
  process.exitCode = 2;
}
