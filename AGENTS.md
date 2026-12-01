# AGENTS.md

拾光（ShiGuang）的 **agent 索引**。先读这一页，再按链接进入具体文档；这里不重复细节。

- 产品：单人、常驻、零打扰的个人智能体；回廊捕获 → 主对话 / 任务 → 记忆 → 透明视界。
- 技术：pnpm monorepo；React 19 + Vite + Tailwind 4 + shadcn/ui；Cloudflare Worker + Durable Object（SQLite）+ 可选 Workflows；Zod 共享契约。
- 运行模型：Anthropic《Building always-on agents》的 Inbox / Timers / Worker / Memory / Permissions / Outbox 循环。

---

## 1. 先读什么

| 你在做什么             | 先读                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| 理解产品与范围         | [README.md](README.md)、[docs/PRD-MVP.md](docs/PRD-MVP.md)                                       |
| 改架构 / 事件流 / 审批 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)、[docs/ALWAYS-ON-AGENT.md](docs/ALWAYS-ON-AGENT.md) |
| 改前端 / 视觉 / 组件   | [DESIGN.md](DESIGN.md)（硬性约束，必读）                                                         |
| 看高层设计与偏差       | [docs/HLD-MVP.md](docs/HLD-MVP.md)                                                               |
| 看后续计划与未决事项   | [docs/ROADMAP.md](docs/ROADMAP.md)、[docs/adr/](docs/adr/)                                       |

`CLAUDE.md` 通过 `@AGENTS.md` 引入本文件；修改索引只改这里。

---

## 2. 硬性设计与文案约束

来自 [DESIGN.md](DESIGN.md) §2，任何前端改动都必须遵守：

- **单一线性的信息流**：全站一个内容列（桌面 `max-w-3xl`），没有左侧栏、没有并列面板；回廊与主对话都是「旧 → 新」的流，底部固定 Composer。
- **禁止大框套小框**，禁止嵌套卡片与多余分割线。
- **禁止标语、副标题、次级标签和解释性描述文字**。
- **用排版对齐和间距区分内容层级**，不靠文字解释界面。
- 玻璃只用于漂浮层（顶栏、弹窗、Sheet、Composer）；状态用「圆点 + 文字」，不用徽章。
- 设计令牌只在 `apps/web/src/styles.css` 定义；组件用 `cn()`，不写第二套 Button/Dialog，不直接写十六进制色。

---

## 3. 常用命令

前置：Node ≥ 22.12、pnpm 9.15（`corepack enable`）。

```bash
pnpm install
pnpm dev            # 构建 Web，并行启动 API(8787) + Vite(5173)
pnpm dev:api        # 仅 Worker；需先构建 Web
pnpm dev:web        # 仅 Vite
pnpm build          # Web 构建 + Worker dry-run 打包
pnpm typecheck      # 三个 workspace
pnpm lint           # ESLint flat config
pnpm test           # Vitest：shared / api / web
pnpm test:api
pnpm test:web
pnpm format         # Prettier
```

- 本地环境变量在 `apps/api/.dev.vars`（已 gitignore）：`APP_PASSCODE`、`SESSION_SECRET` 必填。
- 不配置模型密钥时使用确定性 **Mock LLM**，可跑通全流程；测试强制 mock + 内联 Workflows。
- 本地数据在 `apps/api/.wrangler/`（已 gitignore），删除即可重置。
- 开发地址：<http://localhost:5173>；API：<http://127.0.0.1:8787>。

---

## 4. 仓库地图

```
apps/
  api/                      Cloudflare Worker
    src/http/               Hono 路由、认证、校验
    src/durable/            UserHub DO、SQLite schema、repos
    src/agent/              prompts、tools、runner、dreaming、LLM adapter
    src/workflows/          可选 Task / Dreaming Workflows
    src/services/           邮件、网页读取、搜索
    test/                   Miniflare 集成测试
  web/                      React PWA
    src/pages/              回廊 / 主对话 / 任务 / 记忆 / 视界 / 登录
    src/components/         布局、Outbox 卡片、审批、组合 UI
      ui/                   shadcn/ui 基础组件
    src/lib/                API client、实时连接、handoff、工具函数
    components.json         shadcn 配置
packages/
  shared/                   Zod 契约与领域类型
docs/
  PRD-MVP.md                产品需求
  HLD-MVP.md                高层设计
  ARCHITECTURE.md           当前实现与 HLD 偏差
  ALWAYS-ON-AGENT.md        六原语与代码映射
  ROADMAP.md                后续计划
  adr/                      架构决策
DESIGN.md                   设计体系与硬性约束
AGENTS.md                   本索引
CLAUDE.md                   指向本索引
```

---

## 5. 关键实现位置

| 主题                     | 位置                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------- |
| 事件 Inbox / Worker 循环 | `apps/api/src/durable/user-hub.ts`（`sendChat`、`drainSession`、`runSessionNow`）   |
| Inbox repo               | `apps/api/src/durable/repos/inbox.ts`                                               |
| Timers / Routines        | `apps/api/src/durable/repos/routines.ts`、`apps/api/src/lib/cron.ts`                |
| Memory / Dreaming        | `apps/api/src/durable/repos/memory.ts`、`apps/api/src/agent/dreaming.ts`            |
| Permissions / 审批       | `apps/api/src/durable/repos/approvals.ts`、`agent/tools.ts`                         |
| Outbox / 实时推送        | `apps/api/src/durable/repos/outbox.ts`、`packages/shared/src/contracts.ts`（WS 帧） |
| Agent prompt             | `apps/api/src/agent/prompts.ts`                                                     |
| 共享契约                 | `packages/shared/src/contracts.ts`                                                  |
| 设计令牌                 | `apps/web/src/styles.css`                                                           |
| 应用级 UI 组合           | `apps/web/src/components/ui.tsx`                                                    |
| 回廊 → 对话引用          | `apps/web/src/lib/handoff.ts`、`apps/web/src/pages/ChatPage.tsx`                    |

---

## 6. 约定与边界

- **pnpm only**；workspace 依赖用 `workspace:*`，不要用 npm 安装。
- TypeScript strict + `noUncheckedIndexedAccess` + `noUnusedLocals`；提交前跑 `typecheck`、`lint`、`test`、`build`。
- 前后端共享 Zod 契约；新增 API 字段先改 `packages/shared/src/contracts.ts`。
- 前端数据用 TanStack Query；实时用 WSS，断线重连后失效查询。
- **单人系统**：所有数据在 `idFromName("owner")` 的 UserHub DO；没有多租户。
- 外部副作用（邮件等）必须走审批；不要绕过 `approvals`。
- `.dev.vars`、`.wrangler/`、`dist/` 不提交；不要提交任何密钥。
- 回廊记录没有「已移交」状态；「和拾光聊聊」只带入引用，不直接发送（见 [DESIGN.md](DESIGN.md) §6）。
- 当前无 License；部署与 Cloudflare 计划、模型供应商等未决事项见 [docs/ROADMAP.md](docs/ROADMAP.md)。

---

## 7. 改前端时的最小清单

1. 读 [DESIGN.md](DESIGN.md) §2 的硬性约束与 §6 对应页面模式。
2. 复用 `components/ui/` 的 shadcn 组件；新增变体而不是复制组件。
3. 不加标语/副标题/解释句，不加卡片嵌套与分割线；用间距和对齐。
4. 令牌只从 `styles.css` 取；不写 hex。
5. 跑 `pnpm --filter @shiguang/web typecheck`、`pnpm lint`、`pnpm test:web`、`pnpm --filter @shiguang/web build`。
6. 在 1440×900 与 375×812 下走查；确认没有空状态解释文字与横向溢出。

---

## Agent skills

### Issue tracker

本地 markdown，spec 与工单在 `docs/specs/<feature>/`。见 `docs/agents/issue-tracker.md`。

### Triage labels

默认五档：`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`。见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文：根目录 `CONTEXT.md`（可选，按需创建）+ `docs/adr/`。见 `docs/agents/domain.md`。
