import { spawnSync } from "node:child_process";
import { log } from "node:console";
import fs from "node:fs";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { parseArgs } from "node:util";
import { edgeFields, isKnownPhase } from "./baseline/registry.mjs";
import { DEFAULT_WORKSPACES, RULES } from "./check-size.mjs";

// 比较器及其依赖随此脚本从可信目录加载，工作目录始终是候选树。
const cli = fileURLToPath(new URL("./check-baseline.mjs", import.meta.url));
const SHA_PATTERN = /^[a-f0-9]{40}$/;
const REPORT_ARRAYS = [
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
const APPROVAL_URL_PATTERN =
  /^https:\/\/github\.com\/clerimia\/shiguang\/(?:issues\/[1-9]\d*#issuecomment-|pull\/[1-9]\d*#(?:issuecomment-|discussion_r|pullrequestreview-))[1-9]\d*$/;
const KINDS = new Set(["type", "mixed", "runtime"]);
const SYNTAXES = new Set([
  "import",
  "export",
  "side-effect",
  "import-equals",
  "import-type",
  "dynamic",
]);
const SIZE_OVER_LIMIT_RULES = new Set(
  Object.values(RULES)
    .filter((rule) => rule.level === "over_limit")
    .map((rule) => rule.ruleId),
);
const BOUNDARY_RULES = new Set([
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
const KNOWN_SUGGESTIONS = {
  SIZE_WARN_601_800: RULES.SIZE_WARN_601_800.suggestedAction,
  SIZE_BLOCK_NEW_801_1000: RULES.SIZE_BLOCK_NEW_801_1000.suggestedAction,
  SIZE_PRIORITY_GT_1000: RULES.SIZE_PRIORITY_GT_1000.suggestedAction,
  PACKAGE_PRIVATE: "改用目标包 exports 声明的公开入口，禁止跨包直引源码。",
  APP_TO_APP: "应用之间通过协议通信，共用契约经 Shared 公开。",
  SHARED_TO_APP: "Shared 保持独立，将应用逻辑留在调用方。",
  MACHINE_SHARED_RUNTIME: "保持 Machine 独立运行，用本地协议镜像和共享样本对拍。",
  PRODUCTION_TO_TEST: "把生产能力移回 src，由测试单向消费。",
  DOMAIN_PRIVATE: "经目标领域声明的公开操作访问，双向流程交给上层协调。",
  WEB_TO_PAGE: "由页面组装，通用逻辑下沉到 lib 或领域 model。",
  WEB_UI_BUSINESS: "基础组件通过 props 和回调接收业务行为。",
  WEB_RULE_REACT: "纯规则保持独立，将 React 和路由编排移回 Hook 或页面。",
  API_PRIVATE_REPO: "通过公开 Service、Read 或 Host 端口访问，纯规则和类型移出私有仓储。",
  API_HTTP_AGENT: "通过 UserHub RPC 转发或提取独立校验规则。",
  API_REPO_UPWARD: "提取底层纯规则，生命周期与跨域事务由上层协调。",
  API_SERVICE_DURABLE: "由组合根注入最小端口，避免服务反向装配 DO 内部实现。",
  API_SERVICE_AGENT: "提取模型适配器，由服务和 Agent 单向消费。",
  CYCLE_RUNTIME: "提取下层能力或由上层协调，切断运行时环。",
  CYCLE_TYPE: "复核契约归属，考虑将共享类型移到下层。",
  DYNAMIC_UNKNOWN: "人工核对动态目标，能枚举时改用字面量导入。",
};

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function isPosInt(value) {
  return Number.isInteger(value) && value >= 1;
}

function isConcrete(value) {
  return (
    isNonEmptyString(value) &&
    !/[\\*?]/.test(value) &&
    !value.split("/").some((part) => ["", ".", ".."].includes(part))
  );
}

function isValidFile(value, production) {
  if (!isConcrete(value) || !/\.tsx?$/i.test(value)) return false;
  return (
    DEFAULT_WORKSPACES.some((dir) => value.startsWith(`${dir}/${production ? "src/" : ""}`)) ||
    (!production && value.startsWith("e2e/"))
  );
}

function isValidEdge(row, productionRuntimeOnly = false, allowUnresolvedTarget = false) {
  const targetValid = allowUnresolvedTarget
    ? isNonEmptyString(row?.target)
    : isConcrete(row?.target);
  if (
    !hasExactKeys(row, edgeFields) ||
    !["test", "production"].includes(row.scope) ||
    !isValidFile(row.source, row.scope === "production") ||
    !targetValid ||
    !KINDS.has(row.kind) ||
    !SYNTAXES.has(row.syntax)
  ) {
    return false;
  }
  if (!productionRuntimeOnly) return true;
  return row.scope === "production" && row.kind !== "type" && isValidFile(row.target, true);
}

function isValidChainEdge(row, allowNullTarget = false) {
  if (!isPlainObject(row)) return false;
  if (!["test", "production"].includes(row.scope)) return false;
  if (!isValidFile(row.source, row.scope === "production")) return false;
  if (!isPosInt(row.line) || !isPosInt(row.column)) return false;
  if (!KINDS.has(row.kind) || !SYNTAXES.has(row.syntax)) return false;
  if (row.target === null) {
    if (!allowNullTarget) return false;
  } else if (!isConcrete(row.target)) {
    return false;
  }
  if (Object.hasOwn(row, "specifier") && row.specifier !== undefined) {
    if (typeof row.specifier !== "string") return false;
  }
  if (Object.hasOwn(row, "resolution") && row.resolution !== undefined) {
    if (!isNonEmptyString(row.resolution)) return false;
  }
  if (Object.hasOwn(row, "targetWorkspace") && row.targetWorkspace !== undefined) {
    if (!isNonEmptyString(row.targetWorkspace)) return false;
  }
  return true;
}

function isValidRuleTarget(ruleId, object, allowUnresolvedTarget = false) {
  if (SIZE_OVER_LIMIT_RULES.has(ruleId)) return isValidFile(object, true);
  if (BOUNDARY_RULES.has(ruleId)) return isValidEdge(object, false, allowUnresolvedTarget);
  if (ruleId === "CYCLE_RUNTIME") {
    return (
      hasExactKeys(object, ["edges"]) &&
      Array.isArray(object.edges) &&
      object.edges.length > 0 &&
      object.edges.every((edge) => isValidEdge(edge, true, false))
    );
  }
  return false;
}

function isValidSizeLines(ruleId, lines) {
  if (!Number.isInteger(lines)) return false;
  if (ruleId === "SIZE_BLOCK_NEW_801_1000") return lines >= 801 && lines <= 1000;
  if (ruleId === "SIZE_PRIORITY_GT_1000") return lines >= 1001;
  return false;
}

function isValidFinding(row, kind) {
  if (!isPlainObject(row)) return false;
  const { ruleId, object, suggestion } = row;
  if (!isValidRuleTarget(ruleId, object, true)) return false;
  if (suggestion !== KNOWN_SUGGESTIONS[ruleId]) return false;

  if (SIZE_OVER_LIMIT_RULES.has(ruleId)) {
    if (!isValidSizeLines(ruleId, row.lines)) return false;
  } else if (BOUNDARY_RULES.has(ruleId)) {
    if (!isPosInt(row.line) || !isPosInt(row.column)) return false;
  } else if (ruleId === "CYCLE_RUNTIME") {
    if (
      !Array.isArray(row.members) ||
      row.members.length === 0 ||
      !row.members.every((member) => isValidFile(member, true)) ||
      !Array.isArray(row.chain) ||
      row.chain.length === 0 ||
      !row.chain.every((edge) => isValidChainEdge(edge))
    ) {
      return false;
    }
  } else {
    return false;
  }

  if (kind === "worsened") {
    // 只有 801-1000 升至 >1000 会进入恶化清单，拒绝降档或跨类规则伪装。
    return ruleId === "SIZE_PRIORITY_GT_1000" && row.previous === "SIZE_BLOCK_NEW_801_1000";
  }
  if (kind === "retained") {
    if (ruleId === "CYCLE_RUNTIME") {
      return (
        Array.isArray(row.previousEdges) &&
        row.previousEdges.length > 0 &&
        row.previousEdges.every((edge) => isValidEdge(edge, true, false))
      );
    }
    return (
      row.previous === ruleId ||
      (ruleId === "SIZE_BLOCK_NEW_801_1000" && row.previous === "SIZE_PRIORITY_GT_1000")
    );
  }
  return kind === "added";
}

function isValidRegistryItem(row, isException) {
  const keys = isException
    ? ["ruleId", "object", "reason", "domain", "retire", "owner", "approval"]
    : ["ruleId", "object", "reason", "domain", "retire"];
  return (
    hasExactKeys(row, keys) &&
    isValidRuleTarget(row.ruleId, row.object, false) &&
    isNonEmptyString(row.reason) &&
    isNonEmptyString(row.domain) &&
    isKnownPhase(row.retire) &&
    (!isException || (isNonEmptyString(row.owner) && APPROVAL_URL_PATTERN.test(row.approval)))
  );
}

function isValidWarning(row) {
  return (
    isPlainObject(row) &&
    row.ruleId === "SIZE_WARN_601_800" &&
    isValidFile(row.object, true) &&
    Number.isInteger(row.lines) &&
    row.lines >= 601 &&
    row.lines <= 800 &&
    row.suggestion === KNOWN_SUGGESTIONS.SIZE_WARN_601_800
  );
}

function isValidTypeCycle(row) {
  return (
    isPlainObject(row) &&
    row.ruleId === "CYCLE_TYPE" &&
    row.scope === "production" &&
    isValidFile(row.source, true) &&
    isValidFile(row.target, true) &&
    isPosInt(row.line) &&
    isPosInt(row.column) &&
    KINDS.has(row.kind) &&
    Array.isArray(row.members) &&
    row.members.length > 0 &&
    row.members.every((member) => isValidFile(member, true)) &&
    Array.isArray(row.chain) &&
    row.chain.length > 0 &&
    row.chain.every((edge) => isValidChainEdge(edge)) &&
    row.suggestion === KNOWN_SUGGESTIONS.CYCLE_TYPE
  );
}

function isValidLimitation(row) {
  return (
    isPlainObject(row) &&
    row.ruleId === "DYNAMIC_UNKNOWN" &&
    ["production", "test"].includes(row.scope) &&
    isValidFile(row.source, row.scope === "production") &&
    row.target === null &&
    isPosInt(row.line) &&
    isPosInt(row.column) &&
    KINDS.has(row.kind) &&
    Array.isArray(row.chain) &&
    row.chain.length > 0 &&
    row.chain.every((edge) => isValidChainEdge(edge, true)) &&
    row.suggestion === KNOWN_SUGGESTIONS.DYNAMIC_UNKNOWN
  );
}

function isValidHistogram(hist) {
  return (
    isPlainObject(hist) &&
    Object.entries(hist).every(([key, val]) => /^\d+$/.test(key) && isNonNegInt(val))
  );
}

function isValidHotspot(item) {
  return (
    isPlainObject(item) &&
    isValidFile(item.path, true) &&
    DEFAULT_WORKSPACES.includes(item.workspace) &&
    // 允许合法 TS 空字符串字面量方法名（如 { ""() {} }）。
    typeof item.name === "string" &&
    isPosInt(item.startLine) &&
    isPosInt(item.endLine) &&
    item.endLine >= item.startLine &&
    isPosInt(item.lines) &&
    isNonNegInt(item.paramCount) &&
    isNonNegInt(item.maxNestingDepth) &&
    typeof item.isComponent === "boolean" &&
    typeof item.isHook === "boolean"
  );
}

function isValidComplexity(complexity) {
  if (!isPlainObject(complexity)) return false;
  if (complexity.mode !== "report_only" || complexity.hardBlocking !== false) return false;
  const defs = complexity.definitions;
  if (
    !isPlainObject(defs) ||
    defs.mode !== "report_only" ||
    defs.hardBlocking !== false ||
    !Array.isArray(defs.functionNodes) ||
    defs.functionNodes.length === 0 ||
    !defs.functionNodes.every(isNonEmptyString) ||
    !Array.isArray(defs.nestingControlFlowNodes) ||
    defs.nestingControlFlowNodes.length === 0 ||
    !defs.nestingControlFlowNodes.every(isNonEmptyString) ||
    !["functionLines", "componentRule", "hookRule", "parameterCount", "nestedFunctionScope"].every(
      (key) => isNonEmptyString(defs[key]),
    )
  ) {
    return false;
  }
  const fns = complexity.functions;
  if (
    !hasExactKeys(fns, ["total", "gt100", "gt150", "gt200", "gt300"]) ||
    !Object.values(fns).every(isNonNegInt) ||
    !(
      fns.total >= fns.gt100 &&
      fns.gt100 >= fns.gt150 &&
      fns.gt150 >= fns.gt200 &&
      fns.gt200 >= fns.gt300
    )
  ) {
    return false;
  }
  const comps = complexity.components;
  if (
    !hasExactKeys(comps, ["total", "gt150", "gt250"]) ||
    !Object.values(comps).every(isNonNegInt) ||
    !(comps.total >= comps.gt150 && comps.gt150 >= comps.gt250)
  ) {
    return false;
  }
  const hooks = complexity.hooks;
  if (
    !hasExactKeys(hooks, ["total", "gt100", "gt150"]) ||
    !Object.values(hooks).every(isNonNegInt) ||
    !(hooks.total >= hooks.gt100 && hooks.gt100 >= hooks.gt150)
  ) {
    return false;
  }
  const params = complexity.parameters;
  if (
    !hasExactKeys(params, ["ge5", "ge6", "ge7", "max", "histogram"]) ||
    ![params.ge5, params.ge6, params.ge7, params.max].every(isNonNegInt) ||
    !(params.ge5 >= params.ge6 && params.ge6 >= params.ge7) ||
    !isValidHistogram(params.histogram)
  ) {
    return false;
  }
  const nest = complexity.nesting;
  if (
    !hasExactKeys(nest, ["ge4", "ge5", "ge6", "max", "histogram"]) ||
    ![nest.ge4, nest.ge5, nest.ge6, nest.max].every(isNonNegInt) ||
    !(nest.ge4 >= nest.ge5 && nest.ge5 >= nest.ge6) ||
    !isValidHistogram(nest.histogram)
  ) {
    return false;
  }
  const hotspots = complexity.hotspots;
  return (
    hasExactKeys(hotspots, [
      "longestFunctions",
      "longestComponents",
      "longestHooks",
      "mostParameters",
      "deepestNesting",
    ]) &&
    Object.values(hotspots).every((items) => Array.isArray(items) && items.every(isValidHotspot))
  );
}

function validateWorkspaces(workspaces) {
  const hasE2e = fs.readdirSync(process.cwd()).includes("e2e");
  const expectedCount = hasE2e ? DEFAULT_WORKSPACES.length + 1 : DEFAULT_WORKSPACES.length;
  if (workspaces.length !== expectedCount) return false;
  const seen = new Set();
  for (const row of workspaces) {
    if (!hasExactKeys(row, ["dir", "production", "test"])) return false;
    if (typeof row.dir !== "string" || seen.has(row.dir)) return false;
    if (DEFAULT_WORKSPACES.includes(row.dir)) {
      if (!isPosInt(row.production) || !isNonNegInt(row.test)) return false;
    } else if (hasE2e && row.dir === "e2e") {
      if (row.production !== 0 || !isNonNegInt(row.test)) return false;
    } else {
      return false;
    }
    seen.add(row.dir);
  }
  return DEFAULT_WORKSPACES.every((dir) => seen.has(dir)) && (!hasE2e || seen.has("e2e"));
}

function validateReport(report, child, base, phase) {
  if (child.error != null || child.signal != null) return false;
  if (!isPlainObject(report)) return false;
  if (child.status !== report.exitCode || ![0, 1].includes(child.status)) return false;
  if (report.base !== base || !SHA_PATTERN.test(report.source)) return false;
  if (phase === undefined ? report.phase !== undefined : report.phase !== phase) return false;
  if (!REPORT_ARRAYS.every((key) => Array.isArray(report[key]))) return false;
  const expectedExit =
    report.errors.length || report.added.length || report.worsened.length ? 1 : 0;
  if (report.exitCode !== expectedExit) return false;
  if (
    (report.exceptions.length > 0 || report.retiredExceptions.length > 0) &&
    !isKnownPhase(phase)
  ) {
    return false;
  }
  if (!validateWorkspaces(report.workspaces)) return false;
  if (!isValidComplexity(report.complexity)) return false;
  if (!report.added.every((row) => isValidFinding(row, "added"))) return false;
  if (!report.worsened.every((row) => isValidFinding(row, "worsened"))) return false;
  if (!report.retained.every((row) => isValidFinding(row, "retained"))) return false;
  if (!report.removed.every((row) => isValidRegistryItem(row, false))) return false;
  if (!report.exceptions.every((row) => isValidRegistryItem(row, true))) return false;
  if (!report.retiredExceptions.every((row) => isValidRegistryItem(row, true))) return false;
  if (!report.warnings.every(isValidWarning)) return false;
  if (!report.typeCycles.every(isValidTypeCycle)) return false;
  if (!report.limitations.every(isValidLimitation)) return false;
  if (!report.errors.every(isNonEmptyString)) return false;
  return true;
}

function compare() {
  const { values, tokens } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    tokens: true,
    options: { base: { type: "string" }, phase: { type: "string" } },
  });
  if (new Set(tokens.map((token) => token.name)).size !== tokens.length) throw new Error();
  const { base, phase } = values;
  if (!SHA_PATTERN.test(base ?? "")) throw new Error();
  if (phase !== undefined && !isKnownPhase(phase)) throw new Error();
  const args = [cli, "--format", "json", "--base", base];
  if (phase !== undefined) args.push("--phase", phase);
  const child = spawnSync(process.execPath, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const report = JSON.parse(child.stdout);
  if (!validateReport(report, child, base, phase)) throw new Error();
  const { added, worsened, retained, removed, errors, warnings, typeCycles, limitations } = report;
  log(
    `可信提交 ${base} · 保留 ${retained.length} · 消除 ${removed.length} · 新增 ${added.length} · 恶化 ${worsened.length}`,
  );
  log(`规模提醒 ${warnings.length} · 类型环 ${typeCycles.length} · 动态目标 ${limitations.length}`);
  for (const { ruleId, object, lines, line, column } of [...added, ...worsened]) {
    const location =
      typeof object === "string"
        ? `${object} (${lines} 行)`
        : (object.edges ?? [object])
            .map((edge) => `${edge.source}${line ? `:${line}:${column}` : ""} → ${edge.target}`)
            .join(" / ");
    log(`${ruleId} ${JSON.stringify(location)} ${KNOWN_SUGGESTIONS[ruleId]}`);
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
