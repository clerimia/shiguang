import { spawnSync } from "node:child_process";
import { error, log } from "node:console";
import { existsSync } from "node:fs";
import process from "node:process";
import { parseArgs } from "node:util";

// 逐目录 run，避免递归筛选时缺失的包或脚本被 pnpm 静默略过。
const packages = ["packages/shared", "apps/machine", "apps/web", "apps/api"];
const workspace = (script) => packages.map((dir) => `--dir ${dir} run ${script}`);
const fast = ["format:check", "lint", ...workspace("typecheck"), "typecheck:e2e"];
const linux = ["test:installer", "check:go"];
const vitestCommands = new Set([...workspace("test"), "test:installer"]);
const full = [
  ...fast,
  "check:architecture",
  "test:size",
  "test:deps",
  "test:baseline",
  "test:check",
  "test:guards",
  ...workspace("test"),
  ...linux,
  "test:e2e",
  "test:browser-gate",
  "build",
];

function run({ quick, base, phase }) {
  const results = [];
  let failed = false;
  for (const command of full) {
    if (quick && !fast.includes(command)) {
      results.push(`未执行  ${command}（快速模式）`);
      continue;
    }
    if (linux.includes(command) && process.platform !== "linux") {
      results.push(`未执行  ${command}（需在 Linux 补验）`);
      failed = true;
      continue;
    }
    if (!process.env.npm_execpath || !existsSync(process.env.npm_execpath)) {
      results.push(`未执行  ${command}（找不到 pnpm，请从 pnpm check 启动）`);
      failed = true;
      continue;
    }
    const args = command.split(" ");
    if (vitestCommands.has(command)) {
      // 非 CI 宿主默认允许 .only，统一完整入口显式禁用聚焦避免漏跑用例。
      args.push("--allowOnly=false");
    }
    if (command === "check:architecture") {
      if (!base) {
        results.push(`未执行  ${command}（缺少 --base 可信提交）`);
        failed = true;
        continue;
      }
      args.push("--base", base);
      if (phase !== undefined) args.push("--phase", phase);
    }
    log(`\n▶ pnpm ${command}`);
    const child = spawnSync(process.execPath, [process.env.npm_execpath, ...args], {
      stdio: "inherit",
      env: command === "test:e2e" ? { ...process.env, SHIGUANG_FULL_E2E: "1" } : process.env,
    });
    if (child.status === 0) results.push(`通过    ${command}`);
    else {
      failed = true;
      results.push(`失败    ${command}（${child.error?.code ?? child.signal ?? child.status}）`);
    }
  }
  log("\n检查汇总", ...results.map((line) => `\n${line}`));
  log(failed ? "检查失败" : quick ? "快速检查通过，仍需完整验证" : "完整检查通过");
  return failed ? 1 : 0;
}

let values;
try {
  const parsed = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    tokens: true,
    options: { quick: { type: "boolean" }, base: { type: "string" }, phase: { type: "string" } },
  });
  if (new Set(parsed.tokens.map((token) => token.name)).size !== parsed.tokens.length) {
    throw new Error();
  }
  values = parsed.values;
} catch {
  error("参数无效或重复，仅支持单次 --quick、--base <可信提交完整SHA>、--phase <阶段编号>。");
  process.exitCode = 2;
}
if (values) process.exitCode = run(values);
