# AGENTS.md

拾光（ShiGuang）的 **agent 索引**。先读这一页，再按链接进入具体文档；这里不重复细节。

- 产品：**纯单人自部署**、常驻、零打扰的个人智能体（Bot）。围绕 7 个核心概念收敛：**`Bot` / `Moment Stream（拾光）` / `Chat`（含 `Channel`）/ `Task`（统一一次性与定时 Routine）/ `Memory`（三层类文件系统）/ `Capabilities`（MCP、Skills、个人 VPS `Machine`）/ `Artifacts`（私有交付、按版本公开分享）**，并保留早晚双简报与陪伴日记的日常节律。
- 技术：pnpm monorepo；React 19 + Vite + Tailwind 4 + `@ui-sdk/react` / `@ui-sdk/core` + Service Worker；Cloudflare Worker（Hono 无状态网关）→ `UserHub` Durable Object（SQLite，**免 D1**）+ `@earendil-works/pi-durable` 持久运行时 + R2；Zod 共享契约。

---

## 1. 先读什么

| 你在做什么                              | 先读                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 理解产品范围与用户故事                  | [README.md](README.md)、[docs/PRODUCT.md](docs/PRODUCT.md)（User Stories）                                          |
| 改架构 / 事件流 / 审批                  | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（RFC-0000）                                                            |
| 改存储域 / Vault                        | [docs/arch/STORAGE.md](docs/arch/STORAGE.md)（RFC-0001）                                                            |
| 改初见 / 模型故障 / 记忆权属 / 简报通知 | [初见与记忆](docs/arch/FIRST-MEETING.md)（RFC-0007）                                                                |
| 改交付 / 版本引用 / 公开分享            | [交付与公开分享](docs/arch/ARTIFACTS.md)（RFC-0008）                                                                |
| 改工具面 / 延迟加载 / 压缩              | [docs/arch/TOOLS.md](docs/arch/TOOLS.md)（RFC-0002）                                                                |
| 改 Machine / 多设备 / 浏览器            | [docs/arch/MACHINE-ONBOARDING.md](docs/arch/MACHINE-ONBOARDING.md)（RFC-0006）及 [MACHINE.md](docs/arch/MACHINE.md) |
| 改 Task / 定时调度 / 多 Channel         | [docs/arch/TASKS.md](docs/arch/TASKS.md)（RFC-0004）                                                                |
| 改一刻、线索、离线补传或引用            | [术语](GLOSSARY.md)、[Epic 2](docs/PRODUCT.md#moment-stream)、[RFC-0005](docs/arch/MOMENT-STREAM.md)                |
| 写代码 / 拆模块 / 查规模预算与测试组织  | [通用工程规范](docs/engineering/STANDARDS.md)（领域、命名、中文注释、规模预算与阅读示例）                           |
| 改 Web 分层、状态、引用或 Shared 契约   | [Web 与 Shared 专项规范](docs/engineering/WEB-AND-SHARED.md)（目录、WSS、引用旅程、依赖样例与双端导航）             |
| 改后端 API / UserHub / 调度 / 事务边界  | [后端分层与运行时边界](docs/engineering/BACKEND.md)（两条真实链路、DI、仓储私有边界与 P2-03 依赖样例）              |
| 确认 AI 协作边界或申请规则例外          | [协作权限与例外流程](docs/engineering/STANDARDS.md#ai-collaboration)                                                |
| 改前端 / 视觉 / 组件                    | [DESIGN.md](DESIGN.md)（硬性约束，必读）                                                                            |

`CLAUDE.md` 通过 `@AGENTS.md` 引入本文件；修改索引只改这里。

---

## 2. 硬性设计与文案约束

来自 [DESIGN.md](DESIGN.md) §2，任何前端改动都必须遵守：

- **桌面双栏 · 移动单列**：桌面（≥960px）左栏永久主对话（居中悬浮头像直达助手主页 `/tasks` 含 `动态 / 定时 / 日记` + 右上角搜索/设置）+ Resizable 分界线 + 右栏天空到日落渐变面板（`简报 / 拾光 / 交付 / 记忆` 悬浮胶囊 4-Tab）；单列模式（<960px）的顶栏、消息流、输入框与底部 4-Tab 悬浮胶囊导航（`聊天 / 简报 / 拾光 / 记忆`）统一使用 `.single-col` + `px-3 sm:px-4` 全程自然铺满并等宽齐平，任务与交付由顶栏及对话卡片进入；设置页 `/settings` 采用纯单人 5 组布局（`账号 / 模型 / 能力 / 通用 / 其它`）。
- **禁止大框套小框**，禁止卡片嵌套卡片与多余分割线（右栏内容与助手消息可用单层 `.today-card` / `--bubble-assistant`）。
- **禁止标语、副标题、次级标签和解释性描述文字**。
- **用排版对齐和间距区分内容层级**，不靠文字解释界面。
- 玻璃（`backdrop-filter`）只用于漂浮层（胶囊 Tab、弹窗、Drawer、Composer、菜单）；状态用「圆点 + 文字」，不用装饰徽章；字重仅用 400 / 500。
- 设计令牌只在 `apps/web/src/styles.css` 定义；组件用 `@ui-sdk/react` + `@ui-sdk/core` + `cva` + `cn()`，不写第二套交互原语，不直接写十六进制色（Logo SVG 除外）。

---

## 3. 常用命令

前置：Node ≥ 22.12、pnpm 9.15（`corepack enable`）。选择可信提交、补验 Linux 或排查 CI 时读[统一验收](docs/engineering/CHECKS.md)。

```bash
pnpm install
pnpm dev            # 构建 Web，并行启动 API(8787) + Vite(5173)
pnpm dev:api        # 仅 Worker；需先构建 Web
pnpm dev:web        # 仅 Vite
pnpm build          # 依次构建 machine、Web 静态资源与 Worker dry-run 打包
pnpm typecheck      # 四个 workspace + E2E 类型检查（CI typecheck 作业执行同一根命令）
pnpm typecheck:e2e  # 仅 E2E 类型检查（tsconfig.e2e.json）
pnpm lint           # ESLint flat config
pnpm format:check   # Prettier 格式检查（CI format 作业执行）
pnpm test           # Vitest：shared / machine / api / web
pnpm test:api
pnpm test:web
pnpm test:e2e       # 隔离 Playwright 套件（CI browser）
pnpm check:quick    # 格式、Lint 和类型，列出剩余项
pnpm check -- --base <可信提交完整SHA>  # 完整检查
pnpm format         # Prettier 格式化
```

- 本地环境变量在 `apps/api/.dev.vars`（已 gitignore）：passcode/mock 模式需要 `APP_PASSCODE`、`SESSION_SECRET`；离线 Web Push 可选配置 `VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY`、`VAPID_SUBJECT`（未配时自动降级为仅前台 `Notification API`）。
- 模型与外部能力（Tavily、飞书个人私聊、MCP/Skills 与 VPS Machine）支持在「设置」页内加密配置并热生效，未配置时平滑回退 `.dev.vars`；仅显式 `APP_ENV=development` 且 `LLM_PROVIDER=mock` 时启用确定性 Mock，生产及非开发环境禁用 Mock 并引导修复（`APP_ENV=test` 表述差异归 `HD-06` 待人工确认）。
- 本地数据在仓库根目录 `.wrangler/`（已 gitignore），删除即可重置。
- 开发地址：<http://localhost:5173>；API：<http://127.0.0.1:8787>。

---

## 4. 仓库地图

```
apps/
  api/                      Cloudflare Worker (Hono 无状态网关)
    src/http/               Hono 路由、鉴权中间件、参数校验
    src/durable/            UserHub DO、ModelGuard、SQLite schema、repos
    src/agent/              pi-durable 扩展与工具、LLM Provider、执行剖面、prompts、dreaming、双简报/日记
    src/services/           加密运行时配置、连通测试、搜索/网页读取、SSRF 安全链接预览、记忆导入解析、Web Push (VAPID)
    src/lib/                cron、HKDF/AES-GCM 密钥封装、会话、时间与文本工具
    test/                   Miniflare 集成测试
  machine/                  @shiguang/machine 个人 Linux VPS 执行守护进程
  web/                      React 19 PWA
    public/                 manifest.webmanifest、sw.js（离线 Web Push / PWA Share Target）
    src/pages/              主对话 / 简报 / 拾光 / 交付 / 助手主页（动态·定时·日记） / 记忆 / 设置 / 登录
    src/components/         布局、Outbox 卡片、初见引导、记忆导入弹窗、stream/、组合 UI
      ui/                   @ui-sdk/react + cva 封装基础组件
    src/primitives/         @ui-sdk/core 自定义行为原语
    src/lib/                API client、实时连接、双层通知、离线捕获队列、handoff、工具函数
    src/test/               前端单测
packages/
  shared/                   Zod 契约、通知分类器、领域类型与工具
docs/
  PRODUCT.md                产品需求规格（User Stories，单一事实源）
  ARCHITECTURE.md           RFC-0000：总体四层架构与子架构 RFC 导航
  engineering/
    STANDARDS.md            通用工程规范、规模预算、AI 协作权限、例外流程与测试组织
    WEB-AND-SHARED.md       Web 与 Shared 专项工程规范（目录、状态、WSS、引用与依赖边界）
  arch/
    STORAGE.md              RFC-0001：五处存储域、Vault、Agent 工作区与 Artifacts 生命周期
    TOOLS.md                RFC-0002：工具分层、延迟加载、压缩友好与审批/重放矩阵
    MACHINE.md              RFC-0003：Home 与 Companion 设备分层、零唤醒 WSS 与浏览器接管
    MOMENT-STREAM.md        RFC-0005：一刻、时间流、线索与精确引用
    TASKS.md                RFC-0004：多 Channel 根会话、异步任务编排与 Timer→Inbox→Scheduler 引擎
DESIGN.md                   设计体系与硬性约束
AGENTS.md                   本索引
CLAUDE.md                   指向本索引
```

---

## 5. 约定与边界

- **pnpm only**；workspace 依赖用 `workspace:*`，不要用 npm 安装。
- TypeScript strict + `noUncheckedIndexedAccess` + `noUnusedLocals`；提交前跑 `typecheck`、`lint`、`test`、`build`。
- 前后端共享 Zod 契约；新增 API 字段先改 `packages/shared/src/contracts.ts`。
- 前端数据用 TanStack Query；实时用 WSS，断线重连后失效查询。
- **数据库 Schema 与迁移（存在冲突 · 待人工确认 `HD-07`）**：当前实现中 `apps/api/src/durable/schema.ts` 委托 `apps/api/src/durable/migrations.ts` 执行 `SHIGUANG_MIGRATIONS`（v1–v3）及冻结校验和 `FROZEN_MIGRATION_CHECKSUMS`，与早期“发布前仅维护单结构”文档表述及 [#26](https://github.com/clerimia/shiguang/issues/26) 存在口径冲突。在 `HD-07` 完成人工决策前，禁止改写既有冻结迁移版本、禁止推断已正式上线，权威状态与冲突依据见 [STANDARDS.md](docs/engineering/STANDARDS.md) 与 [Issue #66](https://github.com/clerimia/shiguang/issues/66)。
- **单人实例，免 D1**：1 个部署对应 1 个 `UserHub` Durable Object（SQLite）+ R2 媒体与产物存储；所有外部请求统一先经 Worker 网关转发至 DO。
- **单人边界**：本项目仅服务单人自部署场景，不引入多成员/协管视角或邮件发信链路。
- **高风险操作走通用审批挂起**：不要绕过 `approvals` 与 `ToolPark` / Signal 挂起确认机制（服务于受限 MCP 工具及 `confirm_high_risk` 协管电脑上的高危操作；Bot 专属 `autonomous` 电脑默认自动执行）。
- **显式原子交付**：VPS 上的临时脚本属于草稿工作区，只有显式发布才进入私有 `Artifacts`，公网分享另需主人确认指定版本。
- **拾光（Moment Stream）零污染**：一条记录称 Moment，纯落库不触发 AI；「和拾光聊聊」只带入引用，不直接发送，不标记“已移交”。
- `.dev.vars`、`.wrangler/`、`dist/` 不提交；不要提交任何密钥。

---

## 6. 改前端时的最小清单

1. **ui-sdk 规范**：before using ui-sdk, follow the `ui-sdk` skill if it's installed, and read `apps/web/node_modules/@ui-sdk/react/docs/llms.txt`. To build a new component, also search `apps/web/node_modules/@ui-sdk/react/docs/core.md` by heading, and read `rendering.md` next to it.
2. 读 [DESIGN.md](DESIGN.md) §2 的硬性约束与 §6 对应页面模式。
3. 复用 `components/ui/` 的 `@ui-sdk/react` 封装组件与 `primitives/` 原语；新增变体而不是复制组件。
4. 不加标语/副标题/解释句，不加卡片嵌套与分割线；用间距和对齐；字重仅 400 / 500。
5. 令牌只从 `styles.css` 取；不写 hex（Logo SVG 除外）。
6. 跑 `pnpm --filter @shiguang/web typecheck`、`pnpm lint`、`pnpm test:web`、`pnpm --filter @shiguang/web build`。
7. 在 1440×900、960×768 与 375×812 下走查；确认没有空状态解释文字与横向溢出。

---

## Agent skills

### Issue tracker

GitHub Issues（仓库为 public）。规格与工单都在仓库的 Issues 里，标签见下一节。用 `gh issue list` / `gh issue create` 读写。

查阅或更新工程治理路线、阶段审计、决策记录和执行清单时，使用 [GitHub Issues 治理索引](https://github.com/clerimia/shiguang/issues/51#issuecomment-8180451610)。仓库仅保留长期工程规范和索引。

### Triage labels

默认五档：`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`。

### Domain docs

单上下文：根目录 `CONTEXT.md`（可选，按需创建）。
