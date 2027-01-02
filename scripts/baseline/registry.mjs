import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { TextDecoder } from "node:util";
import { analyzeCycles } from "../deps/cycles.mjs";
import { DEFAULT_WORKSPACES, RULES } from "../check-size.mjs";

const ledger = "scripts/baseline/registry.json";
const sha = /^[a-f0-9]{40}$/;
// 只保留离线校验所需的各阶段末项编号。路线变更时对照 Issue 56 的执行清单复核。
const lastStep = { P1: 4, P2: 6, P3: 7, P4: 3, P5: 4, P6: 7, P7: 3, P8: 1 };

export function isKnownPhase(value) {
  if (typeof value !== "string" || !/^P[1-8]-\d{2}$/.test(value)) return false;
  const [phase, step] = value.split("-");
  return Number(step) >= 1 && Number(step) <= lastStep[phase];
}

const approvalUrlPattern =
  /^https:\/\/github\.com\/clerimia\/shiguang\/(?:issues\/[1-9]\d*#issuecomment-|pull\/[1-9]\d*#(?:issuecomment-|discussion_r|pullrequestreview-))[1-9]\d*$/;
export const edgeFields = ["source", "target", "scope", "kind", "syntax"];
// 登记格式只接受当前可拦截的边界规则。新规则需连同登记格式和相邻反例一起审查。
const boundaryRules = new Set([
  "PACKAGE_PRIVATE",
  "APP_TO_APP",
  "SHARED_TO_APP",
  "MACHINE_SHARED_RUNTIME",
  "PRODUCTION_TO_TEST",
  "DOMAIN_PRIVATE",
  "WEB_TO_PAGE",
  "WEB_UI_BUSINESS",
  "WEB_RULE_REACT",
  "API_PRIVATE_REPO",
  "API_HTTP_AGENT",
  "API_REPO_UPWARD",
  "API_SERVICE_DURABLE",
  "API_SERVICE_AGENT",
]);

function fields(row, keys) {
  return (
    row &&
    typeof row === "object" &&
    Object.keys(row).length === keys.length &&
    keys.every((key) => Object.hasOwn(row, key))
  );
}

function text(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function concrete(value) {
  return (
    text(value) &&
    !/[\\*?]/.test(value) &&
    !value.split("/").some((part) => ["", ".", ".."].includes(part))
  );
}

function file(value, production) {
  if (!concrete(value) || !/\.tsx?$/i.test(value)) return false;
  return (
    DEFAULT_WORKSPACES.some((dir) => value.startsWith(`${dir}/${production ? "src/" : ""}`)) ||
    (!production && value.startsWith("e2e/"))
  );
}

function edge(row) {
  return (
    fields(row, edgeFields) &&
    ["test", "production"].includes(row.scope) &&
    file(row.source, row.scope === "production") &&
    concrete(row.target) &&
    ["type", "mixed", "runtime"].includes(row.kind) &&
    ["import", "export", "side-effect", "import-equals", "import-type", "dynamic"].includes(
      row.syntax,
    )
  );
}

function isValidTarget({ ruleId, object }) {
  if (RULES[ruleId]?.level === "over_limit" && typeof ruleId === "string")
    return file(object, true);
  if (boundaryRules.has(ruleId)) return edge(object);
  if (ruleId !== "CYCLE_RUNTIME" || !fields(object, ["edges"]) || !Array.isArray(object.edges))
    return false;
  const { edges } = object;
  if (
    !edges.every(
      (row) =>
        edge(row) && row.scope === "production" && row.kind !== "type" && file(row.target, true),
    )
  )
    return false;
  const { runtimeCycles } = analyzeCycles(edges);
  return (
    runtimeCycles.length === 1 &&
    runtimeCycles[0].members.length ===
      new Set(edges.flatMap((row) => [row.source, row.target])).size
  );
}

function validate(registry) {
  if (
    !fields(registry, ["schemaVersion", "source", "entries", "exceptions"]) ||
    registry.schemaVersion !== 1 ||
    !text(registry.source) ||
    !sha.test(registry.source)
  )
    throw new Error("基线格式或来源无效");
  for (const [label, rows, exception] of [
    ["基线", registry.entries, false],
    ["例外", registry.exceptions, true],
  ]) {
    const keys = ["ruleId", "object", "reason", "domain", "retire"];
    if (exception) keys.push("owner", "approval");
    if (!Array.isArray(rows)) throw new Error(`${label}清单缺失`);
    for (const [index, row] of rows.entries()) {
      if (
        !fields(row, keys) ||
        !text(row.reason) ||
        !text(row.domain) ||
        !isKnownPhase(row.retire) ||
        !isValidTarget(row) ||
        (exception &&
          (!text(row.owner) || !text(row.approval) || !approvalUrlPattern.test(row.approval)))
      ) {
        throw new Error(`${label}第 ${index + 1} 项的对象、规则或登记字段无效`);
      }
    }
  }
  return registry;
}

function git(...args) {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function readRegistries(base) {
  if (!sha.test(base)) throw new Error("--base 需要可信提交的完整 SHA");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // 只取提交对象中的数据，不执行该版本的脚本，也不回退到工作树或索引。
  if (git("cat-file", "-t", base).toString().trim() !== "commit")
    throw new Error("可信版本必须是提交");
  const trusted = validate(
    JSON.parse(decoder.decode(git("cat-file", "blob", `${base}:${ledger}`))),
  );
  git("merge-base", "--is-ancestor", trusted.source, base);
  const candidate = validate(JSON.parse(decoder.decode(fs.readFileSync(ledger))));
  if (candidate.source !== trusted.source) throw new Error("候选基线改写采集版本");
  return { trusted, candidate };
}
