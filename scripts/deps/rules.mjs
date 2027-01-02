const advice = {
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

export function finding(ruleId, chain, members) {
  const { source, target, line, column, kind, scope } = chain[0];
  return {
    ruleId,
    scope,
    source,
    target,
    line,
    column,
    kind,
    chain,
    members,
    suggestion: advice[ruleId],
  };
}

const domainOf = (file) => file.match(/^(?:features|domains)\/[^/]+\//)?.[0];
const hub = "durable/user-hub.ts";
const webPublicOperations = new Set(["features/chat/handoff.ts"]);

function isPrivateDomain(source, target, workspace) {
  const domain = domainOf(target);
  const sameDomain =
    workspace === "apps/api" ? owner(source) === owner(target) : domain === domainOf(source);
  if (!domain || sameDomain) return false;
  if (workspace === "apps/web" && webPublicOperations.has(target)) return false;
  return !/^index\.tsx?$/.test(target.slice(domain.length));
}

function webRules(source, target, edge) {
  const rules = [];
  const shell =
    source === "components/Layout.tsx" && /^pages\/(Chat|MomentStream)Page\.tsx$/.test(target);
  if (
    !shell &&
    (/^(lib|components|primitives|infra)\//.test(source) || webPublicOperations.has(source)) &&
    (target.startsWith("pages/") || /^features\/[^/]+\/.*Page\.tsx$/.test(target))
  ) {
    rules.push("WEB_TO_PAGE");
  }
  if (
    /^(components\/ui|primitives)\//.test(source) &&
    (/^(lib\/(?!utils\.ts$)|features\/|domains\/)/.test(target) ||
      /^react-router(-dom)?(\/|$)/.test(edge.specifier))
  ) {
    rules.push("WEB_UI_BUSINESS");
  }
  if (
    (source === "lib/stream-helpers.ts" || /^features\/[^/]+\/model\//.test(source)) &&
    /^(react|react-dom|react-router|react-router-dom)(\/|$)/.test(edge.specifier)
  ) {
    rules.push("WEB_RULE_REACT");
  }
  return rules;
}

// 旧目录不表达领域归属，按后端规范 §5 的对应关系辨认同域调用。
const legacyDomains = {
  moment: [
    "durable/repos/moments",
    "durable/repos/moment-index",
    "durable/repos/moment-reads",
    "durable/repos/threads",
    "durable/repos/tags",
    "durable/moment-lifecycle",
  ],
  task: [
    "durable/repos/tasks",
    "durable/repos/triggers",
    "durable/task-coordinator",
    "durable/task-scheduler",
  ],
  approval: ["durable/repos/approvals", "durable/repos/browser-handoffs"],
  artifact: [
    "durable/repos/artifacts",
    "durable/artifact-gc",
    "durable/artifact-publication",
    "durable/artifact-shares",
  ],
  memory: ["durable/repos/memory", "services/profile", "services/memory-import"],
  machine: ["durable/repos/machines", "durable/machine-runtime"],
  push: ["durable/repos/push", "services/push"],
};

function owner(file) {
  if (domainOf(file)) return domainOf(file).split("/")[1];
  const name = file.replace(/\.ts$/, "");
  return Object.keys(legacyDomains).find((key) => legacyDomains[key].includes(name));
}

const repository = (file) => file.startsWith("durable/repos/") || /\.repo\.tsx?$/.test(file);
const service = (file) => file.startsWith("services/") || /\.service\.tsx?$/.test(file);

function apiRules(source, target, edge) {
  const rules = [];
  if (
    repository(target) &&
    source !== hub &&
    (!owner(source) || owner(source) !== owner(target) || /\.controller\.tsx?$/.test(source))
  ) {
    rules.push("API_PRIVATE_REPO");
  }
  if (source.startsWith("http/") && target.startsWith("agent/")) rules.push("API_HTTP_AGENT");
  if (
    repository(source) &&
    (service(target) ||
      /^(http|agent|channels)\//.test(target) ||
      (target.startsWith("durable/") && !repository(target) && target !== "durable/sqlite.ts"))
  ) {
    rules.push("API_REPO_UPWARD");
  }
  if (service(source) && edge.kind !== "type") {
    if (target.startsWith("durable/") && !repository(target)) rules.push("API_SERVICE_DURABLE");
    if (target.startsWith("agent/")) rules.push("API_SERVICE_AGENT");
  }
  return rules;
}

export function boundaryRules(edge, workspace, targetScope) {
  const { targetWorkspace: other, resolution, kind, scope } = edge;
  const rules = [];
  if (scope === "production" && targetScope === "test") rules.push("PRODUCTION_TO_TEST");
  if (other && other !== workspace) {
    if (resolution !== "public") rules.push("PACKAGE_PRIVATE");
    if (other.startsWith("apps/") && workspace.startsWith("apps/")) rules.push("APP_TO_APP");
    if (workspace === "packages/shared") rules.push("SHARED_TO_APP");
    if (
      workspace === "apps/machine" &&
      other === "packages/shared" &&
      scope === "production" &&
      kind !== "type"
    ) {
      rules.push("MACHINE_SHARED_RUNTIME");
    }
    return rules;
  }
  const prefix = `${workspace}/src/`;
  const source = edge.source.slice(prefix.length);
  const target = edge.target.startsWith(prefix) ? edge.target.slice(prefix.length) : "";
  if (
    isPrivateDomain(source, target, workspace) &&
    !(workspace === "apps/api" && source === hub && (repository(target) || service(target)))
  ) {
    rules.push("DOMAIN_PRIVATE");
  }
  if (workspace === "apps/web") rules.push(...webRules(source, target, edge));
  if (workspace === "apps/api" && scope === "production")
    rules.push(...apiRules(source, target, edge));
  return rules;
}
