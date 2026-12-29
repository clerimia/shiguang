# 贡献指南

这是一个单人自部署个人智能体项目，代码按可持续演进的方式组织。本文聚焦本地开发、分层基础约定、测试入口与安全清单；全仓权威文档分工、通用工程原则与 AI 协作边界见 [docs/engineering/STANDARDS.md](docs/engineering/STANDARDS.md) §1。

## 环境

```bash
corepack enable
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars
pnpm dev
```

详细的本地与部署说明见 [README.md](README.md)。

## 修改前

1. 先读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，确认改动落在正确的层。
2. 涉及产品行为时，先对照 [docs/PRODUCT.md](docs/PRODUCT.md)。
3. 新的跨端数据形状，先改 `packages/shared/src/contracts.ts`，再改 API 与前端。

## 分层约定

### 契约（`packages/shared`）

- 所有请求/响应、WS 帧、Outbox 消息都以 Zod schema 为唯一事实源，类型一律由 `z.infer` 推导。
- ID 使用带前缀的 UUID（`newId("atom")`），API 边界时间使用 ISO 字符串，SQLite 内使用 epoch ms。
- 新增消息 part 类型时，必须同步 `messagePartSchema` 判别联合与前端 `MessageView` 的渲染分支；未知 part 类型由契约降级为纯文本，不报错。

### API（`apps/api`）

- 路由只做认证后的参数校验与调用：`readJson` / `readQuery` → `getHub(c.env).<method>` → `c.json`。
- 同步写入（拾光（Moment Stream）、记忆、任务创建）直接读写 DO SQLite；需要模型思考的动作进入 Event Inbox，返回 `202`。
- 业务错误抛 `ApiError(status, code, message)`；错误响应统一由 `errorResponse` 序列化。
- SQL 放在 `src/durable/repos/`，不要散落在路由或 Agent 代码里。
- 数据库 Schema 由 `apps/api/src/durable/schema.ts` 委托 `apps/api/src/durable/migrations.ts`（当前含 `SHIGUANG_MIGRATIONS` v1–v3 及冻结校验和 `FROZEN_MIGRATION_CHECKSUMS`）。该实现与早期“发布前单结构”口径存在冲突（`HD-07` 待人工确认）：未获确认前禁止改写既有冻结版本，也不据此推断已上线。
- 搜索优先走 FTS5 trigram，并保留短查询/无 FTS 时的 `LIKE` 降级路径。
- 高风险操作（VPS Machine、受限外部 MCP 工具等）必须走通用审批挂起流程，不得直接执行。

### Agent（`apps/api/src/agent`）

- 系统提示只描述稳定行为，不写入用户私密数据；用户上下文从记忆与拾光（Moment Stream）动态注入。
- 新增工具时同时定义 JSON Schema、执行分支、返回语义；终态工具必须告知 runner 停止后续步骤。
- 不修改拾光（Moment Stream）历史；写入记忆要精炼，并在 Outbox 中带 `updated_memory_paths`，便于 UI 显示来源。
- Mock LLM 保持确定性，但仅在显式 `APP_ENV=development` 且 `LLM_PROVIDER=mock` 时启用；非开发环境（含生产与未配置密钥）不自动回退 Mock（`APP_ENV=test` 口径差异归 `HD-06` 待人工确认）。

### 前端（`apps/web`）

- 服务端状态统一交给 TanStack Query；query key 约定见现有页面（`["chat"]`、`["tasks"]`、`["memory", path]` 等）。
- WSS 收到事件时优先更新或失效对应 query，不要把实时数据复制到独立 store。
- 页面文案使用中文；新增颜色/字体优先复用 `src/styles.css` 中的设计令牌。
- 卡片统一经 `OutboxCardView` 渲染；不要在页面里复制卡片分支。
- 移动端布局优先，提交前至少检查 375px 宽度与桌面宽度。

## 代码风格

- TypeScript strict；避免 `any`，跨 RPC 的错误按结构识别。
- 仅类型导入使用 `import type`；共享包与前端均使用具名导出。
- 提交前运行：

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

- Prettier 与 ESLint 是权威格式；不要手工对抗格式化结果。
- 注释解释“为什么”，不复述代码。

## 提交与分支

- 从 `main` 切出短分支：`feat/chat-approvals`、`fix/memory-conflict`、`docs/architecture`。
- 提交信息使用 Conventional Commits：
  - `feat(web): add stream multi-select handoff`
  - `fix(api): return 409 on stale memory version`
  - `docs: record optional workflows decision`
- 一个提交解决一件事；数据库定义与对应代码放在同一个提交/PR。
- PR 描述写清：用户可见变化、验证方式、风险与回滚方式。

## 测试

- API 集成测试在 `apps/api/test/`，基于 `@cloudflare/vitest-plugin`（配置见 `apps/api/vitest.config.ts`，非旧版 pool 插件）：
  - `cloudflare:test` 中的 `SELF` 与 `env` 均已标注 `@deprecated`（当前存量测试仍多处导入 `env`，未使用 `SELF`）；新测试的默认替代方式为从 `"cloudflare:workers"` 导入 `exports` 与 `env`，普通请求使用 `exports.default.fetch()` 走默认 `main` Worker 与测试绑定。
  - 需要按用例注入自定义 `Env`（例如切换 `PUBLIC_SHARE_ENABLED`、`RECOVERY_MODE`、`APP_ENV` 或自定义绑定）时，因 `exports.default.fetch()` 固定使用 Miniflare 默认绑定，应显式调用 `worker.fetch(request, customEnv, createExecutionContext())`（或针对 Hono 路由层调用 `app.request(..., customEnv)`），并在涉及 `waitUntil` 时配合 `waitOnExecutionContext(ctx)`。
  - `cloudflare:test` 的非弃用运行时辅助包括 `reset()`、`runInDurableObject()`、`runDurableObjectAlarm()`、`createExecutionContext()` 与 `waitOnExecutionContext()`；优先覆盖契约、状态机、权限与错误路径。
- 纯逻辑与 UI 辅助函数用 Vitest 单测；组件测试目前只覆盖工具层，新增测试请沿用现有环境。
- E2E 类型检查覆盖 `playwright.config.ts`、`e2e/harness.ts` 与两套 Playwright 套件（`e2e/core-flows.spec.ts`、`e2e/pwa-offline.spec.ts`）：
  - `pnpm typecheck:e2e`：仅校验 E2E 配置、辅助代码与测试文件（已并入 `pnpm typecheck`，随现有 CI `typecheck` 作业自动执行，不改变四个 workspace 的检查范围）。
  - `pnpm test:e2e`：先构建 `apps/web/dist`，再以临时持久化目录、随机回环端口、合成口令/密钥与 `mock` LLM 启动隔离 `wrangler dev` 执行真实鉴权、持久化与浏览器套件（尚未接入常规 CI，待 P2-06）。`e2e/harness.ts` 会显式覆盖 `.dev.vars.example` 中的外部凭据变量，避免本地 `.dev.vars` 漏入测试进程。
  - 若未安装 Playwright 内置 Chromium，在 Windows/macOS 会自动回退系统 Chrome；也可通过 `PLAYWRIGHT_CHROMIUM_CHANNEL` 指定通道，或在 Linux/CI 先执行 `pnpm exec playwright install chromium`。
  - 排查失败时先看报错阶段：`wrangler dev exited early`、`Timed out waiting for isolated wrangler dev`、浏览器可执行文件缺失属于**环境失败**；`expect(...)` 断言失败并附带视口标签、截图与 `test-results/**/trace.zip` 属于**行为回归**。`test-results/` 与 `playwright-report/` 已 gitignore，不提交到仓库。
- 修复 bug 时先补一个会失败的测试，再修。

## 安全

- 不提交 `.dev.vars`、`.env`、真实密钥或导出的用户数据。
- 日志中不要打印完整口令、Cookie、邮件正文或记忆文件内容。
- 对外请求设置超时与大小上限；媒体类型与记忆路径必须校验。
- 发现安全问题请私下联系维护者，不要先开公开 issue。

## 文档

- 架构级取舍写进 `docs/ARCHITECTURE.md`。
- 修改环境变量、脚本或部署方式时同步更新 README。
