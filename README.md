# 拾光 ShiGuang

> 把生活与灵感的碎片，交给一段会记得的光。

拾光是一个**单人、常驻、零打扰**的个人智能体。它不要求你每次先打开一个聊天窗口：灵感先落进一条没有 AI 介入的「时光回廊」，需要时再交由主对话或后台任务继续。长期记忆以 Markdown 保存，夜间由 Dreaming 安静整理；所有行为都可以在「透明视界」里回看。

当前仓库是 **MVP 垂直切片**：前后端、持久化、事件驱动运行、Mock LLM、审批流、定时任务、记忆版本与可观测页面均已打通，并有 API 与前端单元测试。

---

## 设计原则

1. **回廊零 AI 污染**：记录是纯粹的。写下即落库，不触发模型、不产生回复。
2. **没有聊天会话列表**：只有一条持续的主对话。长活被拆成后台《任务》，不打断这条线。
3. **默认安静**：定时器与 Dreaming 醒来时，无事可做可以什么都不发。
4. **副作用必须经过你**：发邮件等 Tier 2 工具会挂起为可编辑审批卡，48 小时有效。

## 产品界面

| 页面                           | 作用                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| 时光回廊 `/`                   | 零打扰捕获、图片、线索回复、搜索、编辑/删除、多选带入主对话引用                     |
| 主对话 `/chat`                 | 一条连续对话；文字、任务卡、审批表单、晨间简报、记忆更新出现在同一条消息里          |
| 事情 `/tasks`                  | 我交代过的所有事：后台任务、例程运行、闹钟唤醒；执行轨迹、结论、未读标记、来源筛选  |
| 安排周期任务 `/routines/setup` | 用一句话安排每天几点的事，助手复述确认后落地；不污染主对话                          |
| 活记忆 `/memories`             | `MEMORY.md` 与分文件夹的 Markdown 记忆；编辑、乐观锁冲突提示、版本 diff             |
| 透明视界 `/inspector`          | Inbox、Timers、Permissions、Outbox、运行轨迹、夜间 Dreaming 变更 diff、手动触发整理 |

移动端为悬浮玻璃胶囊导航，桌面端为单列信息流 + 吸顶顶栏。回廊与主对话都是「旧 → 新」的连续流，底部共用同构的 Composer。视觉语言是低饱和蓝灰环境、留白分节、暖金细节点缀；组件基于 **shadcn/ui + Radix + Tailwind CSS 4**，设计令牌、组件规范与待对齐细节见 [DESIGN.md](DESIGN.md)。

---

## 架构

```
┌──────────────────────────────────────┐
│ 浏览器 PWA（React 19 + Vite + Tailwind）│
│ 回廊 / 主对话 / 任务 / 活记忆 / 透明视界 │
└───────────────┬──────────────────────┘
                │ REST /api/*        WSS /ws
┌───────────────▼──────────────────────┐
│ Cloudflare Worker（Hono）              │
│ 口令认证 · 参数校验 · REST · WS 转发    │
│ SPA 静态资源（ASSETS）                 │
└───────────────┬──────────────────────┘
                │ Durable Object RPC
┌───────────────▼──────────────────────────────┐
│ UserHub Durable Object（内嵌 SQLite）          │
│ Inbox · Timers · Outbox · Permissions          │
│ Corridor · Sessions · Tasks · Routines        │
│ Memory + Revisions · Run Traces · Approvals   │
│ Worker/Run · 夜间 Dreaming · WS 广播            │
└──────┬──────────────────┬────────────────────┘
       │                  │
  LLM adapter        Cloudflare Workflows（可选）
  Anthropic /        TaskWorkflow · DreamingWorkflow
  OpenAI 兼容 /
  deterministic Mock
```

- **同步写、异步想**：回廊捕获、记忆编辑、任务创建等直接写 SQLite；对话消息进入 Event Inbox，HTTP 立即返回 `202`，再由 DO 串行唤醒 Agent。
- **Outbox 协议**：Agent 的输出先落 Outbox，再通过 WSS 推送；断线重连后从历史接口补齐，不依赖“在线时才存在”的流。一条 Outbox 记录 = 一条用户可见消息 = 若干 part（文字 / 任务卡 / 审批 / 简报 / 记忆更新 / 问答）。
- **消息有血缘**：每条消息带回合标识、触发类型、触发来源与来源消息，任务结果因此能落回你提问的位置附近。
- **单实例串行**：每个会话通过 Promise 链串行运行，避免同一会话的两次唤醒互相覆盖。
- **可替换模型**：统一 `LlmAdapter`，支持 Anthropic Messages、任意 OpenAI 兼容网关，以及无需密钥的确定性 Mock。模型档、成本档、工具集与上下文基线由执行剖面统一决定。
- **Workflows 可选**：有 Paid 计划时用 Cloudflare Workflows 托管长任务与 Dreaming；没有时设 `USE_WORKFLOWS=false`，在 DO 内联执行。

事件 Inbox、定时器、Worker/Run、记忆、权限、Outbox 与 Anthropic《Building always-on agents》的对应关系，以及更多实现细节与 HLD 偏差记录，见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 技术栈

- **Monorepo**：pnpm workspaces，TypeScript 6（strict + `noUncheckedIndexedAccess`）
- **前端**：React 19、Vite 8、Tailwind CSS 4、shadcn/ui（Radix UI + CVA）、sonner、Figtree Variable、React Router 7、TanStack Query 5、react-markdown、lucide-react、diff
- **边缘服务**：Hono 4、Cloudflare Workers、Durable Objects（SQLite）、R2、Workflows
- **数据**：DO SQLite + FTS5 trigram（不可用时自动降级为 `LIKE` 搜索）
- **契约**：Zod 4，前后端共享于 `@shiguang/shared`
- **质量**：Vitest 4、`@cloudflare/vitest-plugin`、ESLint 10（flat config）、Prettier 3、GitHub Actions

---

## 快速开始

前置：Node.js ≥ 22.12、pnpm 9.15（推荐 `corepack enable`）。本地不需要 Cloudflare 账号。

```bash
corepack enable
pnpm install
```

复制本地环境变量并按认证模式填写配置：

```bash
cp apps/api/.dev.vars.example apps/api/.dev.vars
```

Windows PowerShell 可使用：

```powershell
Copy-Item apps/api/.dev.vars.example apps/api/.dev.vars
```

编辑 `apps/api/.dev.vars`：

- `AUTH_MODE`：`passcode`、`mock` 或 `auth0`。默认使用 `passcode`。
- `HOUSEHOLD_NAME`：家庭实例名称，默认 `拾光`。
- `ADMIN_EMAIL`：首位管理员邮箱，也是 Auth0 模式的初始白名单邮箱。
- `APP_PASSCODE`：passcode/mock 模式的登录口令。
- `SESSION_SECRET`：≥ 32 字节的随机字符串。
- `AUTH0_DOMAIN`、`AUTH0_CLIENT_ID`、`AUTH0_CLIENT_SECRET`：`auth0` 模式的 Auth0 tenant 与应用配置，使用 Passwordless Email OTP。
- 不配置任何模型密钥时，自动使用确定性的 **Mock LLM**，可完整体验捕获、对话、审批、任务与记忆流程。
- 要使用真实模型，填入 `ANTHROPIC_API_KEY`；或设置 `LLM_PROVIDER=openai` + `LLM_API_KEY` + `LLM_BASE_URL` 接入 DeepSeek / Kimi / GLM 等兼容网关。

启动：

```bash
pnpm dev
```

打开 <http://localhost:5173>，输入 `APP_PASSCODE` 登录。该命令会先构建一次 Web，再并行启动 Worker（8787）与 Vite（5173），Vite 将 `/api` 与 `/ws` 代理到 Worker。

> 只启动 API：`pnpm dev:api`。此时 Worker 在 8787 直接提供已构建的 `apps/web/dist`，需先执行 `pnpm --filter @shiguang/web build`。

### 本地数据

Wrangler/Miniflare 会在 `.wrangler/` 下模拟 Durable Object SQLite 与 R2。删除该目录即可重置本地数据。首次启动会自动建表、写入助手种子数据与两份核心记忆文件。

---

## 环境变量

| 变量                  | 必需               | 说明                                                                  |
| --------------------- | ------------------ | --------------------------------------------------------------------- |
| `AUTH_MODE`           | 否                 | `passcode` / `mock` / `auth0`，默认 `passcode`                        |
| `HOUSEHOLD_NAME`      | 否                 | 家庭实例名称，默认 `拾光`                                             |
| `ADMIN_EMAIL`         | auth0 必填         | 首位管理员邮箱与初始邀请白名单                                        |
| `APP_PASSCODE`        | passcode/mock 必填 | 本地口令认证                                                          |
| `SESSION_SECRET`      | 是                 | HMAC 会话签名密钥，建议 32+ 随机字节                                  |
| `AUTH0_DOMAIN`        | auth0 必填         | Auth0 tenant 域名                                                     |
| `AUTH0_CLIENT_ID`     | auth0 必填         | Auth0 应用 Client ID                                                  |
| `AUTH0_CLIENT_SECRET` | auth0 必填         | Auth0 应用 Client Secret                                              |
| `ANTHROPIC_API_KEY`   | 否                 | Anthropic Messages API；缺失时回退 Mock                               |
| `LLM_PROVIDER`        | 否                 | `anthropic` / `openai` / `mock`；配置 `LLM_BASE_URL` 时走 OpenAI 兼容 |
| `LLM_API_KEY`         | 否                 | OpenAI 兼容网关的密钥                                                 |
| `LLM_BASE_URL`        | 否                 | OpenAI 兼容端点，如 `https://api.deepseek.com/v1`                     |
| `LLM_MODEL`           | 否                 | 覆盖 `AGENT_MODEL`；Anthropic 默认 `claude-sonnet-5-5`                |
| `LLM_MODEL_FAST`      | 否                 | 模型档「快」使用的模型                                                |
| `LLM_MODEL_BALANCED`  | 否                 | 模型档「均衡」使用的模型                                              |
| `LLM_MODEL_DEEP`      | 否                 | 模型档「深」使用的模型                                                |
| `AGENT_MODEL`         | 否                 | `wrangler.jsonc` 中的默认模型                                         |
| `RESEND_API_KEY`      | 否                 | 审批通过后真实发信；缺失时模拟发送                                    |
| `EMAIL_FROM`          | 否                 | Resend 已验证发件人，如 `ShiGuang <hi@your.domain>`                   |
| `TAVILY_API_KEY`      | 否                 | 联网搜索；缺失时 Agent 仍可读取已知 URL                               |
| `USE_WORKFLOWS`       | 否                 | 设为 `false` 时任务与 Dreaming 在 DO 内联执行                         |
| `TIMEZONE`            | 否                 | 定时任务与 Dreaming 时区，默认 `Asia/Shanghai`                        |

生产环境请使用 `wrangler secret put <NAME>` 写入密钥，不要把 `.dev.vars` 提交到仓库。

---

## 常用脚本

| 命令                                | 作用                                        |
| ----------------------------------- | ------------------------------------------- |
| `pnpm dev`                          | 构建 Web，并同时启动 Worker 与 Vite         |
| `pnpm dev:api` / `pnpm dev:web`     | 单独启动一端                                |
| `pnpm build`                        | 构建 Web，并用 Wrangler dry-run 打包 Worker |
| `pnpm typecheck`                    | 三个 workspace 的 TypeScript 检查           |
| `pnpm lint` / `pnpm lint:fix`       | ESLint（flat config）                       |
| `pnpm format` / `pnpm format:check` | Prettier                                    |
| `pnpm test`                         | 所有 Vitest 测试                            |
| `pnpm test:api` / `pnpm test:web`   | 仅 API / 仅前端                             |
| `pnpm deploy`                       | 构建 Web 后 `wrangler deploy`               |

---

## 仓库结构

```
apps/
  api/                 Cloudflare Worker
    src/
      http/            Hono 路由、认证中间件、校验
      durable/         UserHub DO、SQLite schema、repositories
      agent/           系统提示、工具、LLM 适配、runner、Dreaming
      workflows/       可选 Task / Dreaming Workflows
      services/        Resend 邮件、网页读取与 Tavily 搜索
    test/              基于 cloudflare:test 的集成测试
  web/                 React PWA
    src/
      pages/           回廊、主对话、任务、记忆、透明视界
      components/      布局、Outbox 卡片、审批表单、应用级组合组件
        ui/            shadcn/ui 基础组件（Button/Card/Dialog/Tabs/…）
      lib/             API client、实时连接、认证、工具函数
    components.json    shadcn/ui 配置
DESIGN.md              设计体系与令牌
AGENTS.md              agent 索引
CLAUDE.md              指向 AGENTS.md

packages/
  shared/              Zod 契约、领域类型与 ID/时间工具
docs/
  PRD-MVP.md           产品需求
  HLD-MVP.md           高层设计
  ARCHITECTURE.md      当前实现与设计偏差
```

---

## 数据与安全

- **认证**：支持 `passcode`、`mock` 与 Auth0 Passwordless Email OTP。成功后签发 90 天有效的 HMAC 会话 Cookie，属性为 `HttpOnly`、`SameSite=Lax`；同时接受 `Authorization: Bearer`。
- **家庭隔离**：一个部署对应一个家庭。每位成员拥有稳定 ID、独立的 `UserHub` Durable Object、SQLite 数据与 `media/<memberId>/` R2 前缀。HouseholdRegistry 维护邀请白名单、成员状态和会话版本。
- **协管**：管理员可以在目标成员允许照护可见时进入只读视角，例程、助手和简报设置支持代调。成员可以随时关闭 `care_visible`。
- **媒体**：图片上传限制 10MB，仅允许 PNG / JPEG / WebP / GIF，key 按成员前缀隔离，经鉴权路由读取。
- **记忆**：所有路径经过 `safeMemoryPath` 校验；`MEMORY.md` 与 `instructions/instructions.md` 不可删除但可编辑。
- **审批**：Tier 2 操作先生成 `approvals` 记录与可编辑卡片，批准后才执行；过期自动失效。

---

## 测试

```bash
pnpm test
```

- `apps/api/test/api.test.ts`：在 Miniflare 中通过 `SELF` 调用真实 Worker，覆盖认证、回廊、搜索、记忆乐观锁与写入守卫、part 协议与消息血缘、统一任务与来源过滤、产出投递规则、例程创建会话、执行剖面设置。
- `apps/api/test/agent.test.ts`：用假的运行时端口驱动 agent 运行循环，断言对外契约（多 part 合成一条消息、冲突时交回当前内容、终态产出摘要必填）。
- `packages/shared/src/contracts.test.ts`：Zod 契约边界。
- `apps/web/src/test/utils.test.ts`：日期分组、状态文案与展示工具。

测试环境强制 `LLM_PROVIDER=mock`、`USE_WORKFLOWS=false`。Mock LLM 可被一条 `[mock]{...}` 指令确定性地驱动，因此工具链与投递规则都能端到端验证。

---

## 部署到 Cloudflare

1. 登录并创建 R2 桶：`wrangler login`、`wrangler r2 bucket create shiguang-media`。
2. 写入密钥：passcode/mock 模式使用 `wrangler secret put APP_PASSCODE` 与 `wrangler secret put SESSION_SECRET`；Auth0 模式改为写入 `AUTH0_CLIENT_SECRET` 与 `SESSION_SECRET`，并配置 `AUTH_MODE`、`ADMIN_EMAIL`、`AUTH0_DOMAIN`、`AUTH0_CLIENT_ID`，以及需要的模型/邮件/搜索密钥。
3. 若使用 Workflows，确认账号为 Workers Paid；否则从 `apps/api/wrangler.jsonc` 移除 `workflows` 块并设置 `USE_WORKFLOWS=false`。
4. 执行 `pnpm deploy`。
5. 在 Cloudflare 控制台绑定自定义域名，并把 Resend 发件域名配置为 `EMAIL_FROM` 中使用的域名。

Wrangler 的 `v1` 注册 `UserHub`，`v2` 新增 `HouseholdRegistry`。首次访问成员的 UserHub 时初始化个人 SQLite 数据。家庭版面向新实例，不自动迁移旧 `owner` 数据，也不读取旧的扁平媒体 key。后续修改 UserHub 的 SQLite schema 时，请在 `apps/api/src/durable/schema.ts` 追加版本，保留已发布的迁移。

---

## 已知边界

- 当前为 **轻量家庭实例**；一个部署服务一个家庭，成员邀请与成员管理由管理员完成。
- 主对话与任务回复是轮询 + WSS 推送的组合；`chat.stream_delta` 帧已定义，但 MVP 的 Agent 运行是整段完成后再投递，尚未逐 token 流式渲染。
- 前端提供 Web App Manifest，但尚未注册 Service Worker，因此离线缓存与完整 PWA 安装体验仍在路线图中。
- `USE_WORKFLOWS=false` 时，长任务运行受 DO 单实例与请求生命周期约束，适合 MVP 与个人使用，不适合高并发。

## 待定决策

产品与部署仍有几项需要拍板：Cloudflare 计划与 Workflows、模型供应商、邮件发件域名、许可协议、部署域名。已知的取舍与偏差记录在 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 的偏差表里。

## 文档

- [Agent 索引](AGENTS.md)（`CLAUDE.md` 引入同一份）
- [设计体系](DESIGN.md)
- [产品需求（MVP）](docs/PRD-MVP.md)
- [高层设计（MVP）](docs/HLD-MVP.md)
- [当前架构与实现偏差](docs/ARCHITECTURE.md)
- [贡献指南](CONTRIBUTING.md)

规格与工单在仓库的 GitHub Issues 里（仓库为 private）。

## License

尚未选择许可证。若是私人项目，可保持 `private` 不添加许可证；若要开源，建议 MIT 或 Apache-2.0。该决定待你确认。
