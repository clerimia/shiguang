# 贡献指南

这是一个单人 MVP，但代码按可持续演进的方式组织。下面的约定用于保持仓库干净、可测试、可回滚。

## 环境

```bash
corepack enable
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars
pnpm dev
```

详细的本地与部署说明见 [README.md](README.md)。

## 修改前

1. 先读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与相关 ADR，确认改动落在正确的层。
2. 涉及产品行为时，先对照 [docs/PRD-MVP.md](docs/PRD-MVP.md) 与 [docs/HLD-MVP.md](docs/HLD-MVP.md)。
3. 新的跨端数据形状，先改 `packages/shared/src/contracts.ts`，再改 API 与前端。

## 分层约定

### 契约（`packages/shared`）

- 所有请求/响应、WS 帧、Outbox 消息都以 Zod schema 为唯一事实源，类型一律由 `z.infer` 推导。
- ID 使用带前缀的 UUID（`newId("atom")`），API 边界时间使用 ISO 字符串，SQLite 内使用 epoch ms。
- 新增消息 part 类型时，必须同步 `messagePartSchema` 判别联合与前端 `MessageView` 的渲染分支；未知 part 类型由契约降级为纯文本，不报错。

### API（`apps/api`）

- 路由只做认证后的参数校验与调用：`readJson` / `readQuery` → `getHub(c.env).<method>` → `c.json`。
- 同步写入（回廊、记忆、任务创建）直接读写 DO SQLite；需要模型思考的动作进入 Event Inbox，返回 `202`。
- 业务错误抛 `ApiError(status, code, message)`；错误响应统一由 `errorResponse` 序列化。
- SQL 放在 `src/durable/repos/`，不要散落在路由或 Agent 代码里。
- 修改 schema 时，只能在 `src/durable/schema.ts` 的迁移列表**追加**新版本；不要改写已发布的迁移。
- 搜索优先走 FTS5 trigram，并保留短查询/无 FTS 时的 `LIKE` 降级路径。
- Tier 2 副作用（邮件等）必须走 `createApproval` + `defer_approval_form`，不得直接执行。

### Agent（`apps/api/src/agent`）

- 系统提示只描述稳定行为，不写入用户私密数据；用户上下文从记忆与回廊动态注入。
- 新增工具时同时定义 JSON Schema、执行分支、返回语义；终态工具必须告知 runner 停止后续步骤。
- 不修改回廊历史；写入记忆要精炼，并在 Outbox 中带 `updated_memory_paths`，便于 UI 显示来源。
- Mock LLM 必须保持确定性，任何新流程都要能在无密钥环境下跑通。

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
pnpm format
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
  - `feat(web): add corridor multi-select handoff`
  - `fix(api): return 409 on stale memory version`
  - `docs: record optional workflows decision`
- 一个提交解决一件事；数据库迁移与对应代码放在同一个提交/PR。
- PR 描述写清：用户可见变化、验证方式、风险与回滚方式。

## 测试

- API 集成测试在 `apps/api/test/`，通过 `cloudflare:test` 的 `SELF` 调真实 Worker；优先覆盖契约、状态机与错误路径。
- 纯逻辑与 UI 辅助函数用 Vitest 单测；组件测试目前只覆盖工具层，新增测试请沿用现有环境。
- 修复 bug 时先补一个会失败的测试，再修。

## 安全

- 不提交 `.dev.vars`、`.env`、真实密钥或导出的用户数据。
- 日志中不要打印完整口令、Cookie、邮件正文或记忆文件内容。
- 对外请求设置超时与大小上限；媒体类型与记忆路径必须校验。
- 发现安全问题请私下联系维护者，不要先开公开 issue。

## 文档

- 架构级取舍写进 `docs/ARCHITECTURE.md` 的偏差表，并在 `docs/HLD-MVP.md` 记录设计意图。
- 修改环境变量、脚本或部署方式时同步更新 README。
