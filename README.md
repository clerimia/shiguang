# 拾光 ShiGuang

> 把生活与灵感的碎片，交给一段会记得的光。

拾光是一个**纯单人自部署、常驻、零打扰**的个人智能体（Bot）。它把传统“用完即关”的临时对话框转变为持续演进的个人助手：灵感先落进没有 AI 介入的「拾光」（Moment Stream），需要时再交给连续主对话或异步后台任务；成果通过显式原子发布沉淀为独立的 `Artifacts`；长期记忆采用可读可改的三层类文件系统（含夜间 `Dreaming` 离线整理）；并保留早晚双简报与陪伴日记的日常节律。

---

## 七个核心概念

| 概念                      | 作用                                                                                                                                             |
| :------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Bot（常驻智能体）**     | 跨端统一的个人助手本体，逻辑常驻、空闲休眠。                                                                                                     |
| **Moment Stream（拾光）** | 每条记录称为[一刻（Moment）](docs/PRODUCT.md#moment-stream)，按发生时间排列；支持文字、多图、语音、文件、链接、标签与命名线索，纯落库不触发 AI。 |
| **Chat（对话）**          | 每个传输通道（**Channel**，如 Web/PWA 与飞书个人私聊）各自对应 1 条独立连续根主线，共享同一 Bot 的记忆、交付与任务池。                           |
| **Task（任务）**          | 统一的异步与定时工作单元，涵盖一次性后台任务、单次预约、周期 **Routine** 与内置系统节律；支持中途纠偏与结论回流。                                |
| **Memory（记忆）**        | 三层类文件系统：不可变原始轨迹 → 主题目录文本记忆（可读可改）→ 轻量常驻索引 + `Dreaming`。                                                       |
| **Capabilities（能力）**  | 复用标准 **MCP** 与 **Skills**，并抽象暴露个人 Linux VPS（**Machine**）。                                                                        |
| **Artifacts（交付）**     | 显式原子发布、独立于对话与 VPS 草稿区留存的静态成果，每次修订追加版本，交给主人不等于向公网分享。                                                |

同时保留**早晚双简报（`/briefing`）与助手陪伴日记（`/diaries/:date`）**，形成「早计划、晚复盘、晚间衔接日记」的日常节律。

---

## 架构总览

采用**无状态边缘网关（Worker）→ 有状态常驻大脑（Durable Object + `pi-durable`）→ 个人执行节点（VPS）**的四层脑手分离拓扑。单人场景下数据全落 DO 内嵌 SQLite（同步强一致，**无需独立中央库 D1**），大文件与二进制交付物存 R2：

```text
① 终端与通道层
   Web/PWA: Moment Stream    Web/PWA: 主交互界面          飞书个人私聊 (Channel)
         │ HTTPS / PWA / 只写 Webhook │ HTTPS / WSS               │ Webhook / 回复
         ▼                         ▼                             ▼
② 边缘接入网关层（Cloudflare Worker + Hono · 唯一公网入口）
   鉴权 · 飞书验签 · 参数校验 · DO 路由转发 · R2 读写代理 · SPA ASSETS
         │ 只写不推理              │ DO Stub / WS 转发
         ▼                         ▼
③ 常驻大脑层（UserHub DO · 单实例 · 内嵌 SQLite + @earendil-works/pi-durable）
   Moment 轻入库通道         连续 Chat / 异步与定时 Task / 通用挂起审批
   (不唤醒 AI 推理)          三层 Memory & Dreaming / 早晚双简报 & 日记
         │                         │
         ▼                         ▼
④ 对象存储与能力执行层
   Cloudflare R2             MCP 工具 & Skills          个人 Linux VPS (Machine)
   (拾光附件/导入原件/Artifacts) (pi-durable 标准复用)     (凭据留存大脑侧，受控执行)
```

更多细节与取舍见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 技术栈

- **Monorepo**：pnpm workspaces，TypeScript strict（`noUncheckedIndexedAccess`）
- **前端**：React 19、Vite、Tailwind CSS 4、`@ui-sdk/react`、`@ui-sdk/core`、CVA、React Router 7、TanStack Query 5、react-markdown、lucide-react、Service Worker（离线 Web Push / PWA Share Target）
- **边缘服务**：Hono、Cloudflare Workers、Durable Objects（SQLite）、R2、`@earendil-works/pi-durable`、`@earendil-works/pi-ai`、`croner`、`fflate`、`saxes`、`unpdf`
- **契约与测试**：Zod 共享契约（`@shiguang/shared`）、Vitest、`@cloudflare/vitest-plugin`、ESLint（flat config）、Prettier

---

## 快速开始

前置：Node.js ≥ 22.12、pnpm 9.15（推荐 `corepack enable`）。本地无需 Cloudflare 账号。

```bash
corepack enable
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars   # PowerShell 用 Copy-Item
pnpm dev
```

打开 <http://localhost:5173>，输入 `APP_PASSCODE` 登录。登录后可在「设置 → 模型」配置真实模型。**仅在显式配置 `APP_ENV=development` 且 `LLM_PROVIDER=mock` 时启用确定性 Mock**；生产环境及非开发环境下禁止 Mock，未配置或失效时引导修复（`APP_ENV=test` 口径差异见 `HD-06` 待人工确认）。全屏初见、真实模型可用性门禁、交付版本引用、隔离网页预览与公开分享（默认 `PUBLIC_SHARE_ENABLED="false"` 关闭）均已有代码落地，但仍存在已知缺口与待完成的真实云端/真机验收，详见 [GitHub Issue #66](https://github.com/clerimia/shiguang/issues/66)。

> 本地数据在 `.wrangler/`（已 gitignore）。当前 `apps/api/src/durable/migrations.ts` 已包含 `SHIGUANG_MIGRATIONS`（v1–v3）及冻结校验和，与早期“发布前仅维护单结构”的说明存在口径冲突（`HD-07` 待人工确认，未确认前不改写既有版本，也不据此推断已正式上线）；若需清空本地开发状态，请先备份并换用新的开发数据目录，浏览器离线队列不会自动导入。

---

## 常用脚本

`pnpm check:quick` 先跑格式、Lint、四包及 E2E 类型检查，列出未执行项。提交前用 `pnpm check -- --base <可信提交完整SHA>` 查看逐项结果。完整通过需要 Chromium 和 Linux 专项，缺少基准或宿主不支持时退出非零。见[本地与 CI 对照、可信版本选择和失败定位](docs/engineering/CHECKS.md)。

| 命令                                | 作用                                                                                                            |
| :---------------------------------- | :-------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                          | 构建 Web，并行启动 Worker（8787）与 Vite（5173）                                                                |
| `pnpm dev:api` / `pnpm dev:web`     | 单独启动后端 / 前端                                                                                             |
| `pnpm build`                        | 依次构建 `@shiguang/machine`、Web 静态资源，并 dry-run 打包 Worker                                              |
| `pnpm typecheck`                    | 四个 workspace 类型检查 + E2E 类型检查（`pnpm -r typecheck && pnpm typecheck:e2e`，已接入 CI `typecheck` 作业） |
| `pnpm typecheck:e2e`                | 仅检查 `playwright.config.ts` 与 `e2e/**/*.ts`（`tsconfig.e2e.json`）                                           |
| `pnpm lint` / `pnpm lint:fix`       | ESLint（flat config）                                                                                           |
| `pnpm format` / `pnpm format:check` | Prettier 格式化 / 格式检查（已接入 CI `format` 作业）                                                           |
| `pnpm check:size`                   | 检查生产 TS/TSX 文件规模与复杂度分布（[用法与口径](docs/engineering/SIZE-CHECK.md)）                            |
| `pnpm test:size`                    | 运行规模检查工具自测                                                                                            |
| `pnpm check:deps`                   | 检查依赖边界与循环依赖（[动态导入、别名与条件导出解析、规则及退出码](docs/engineering/DEPENDENCY-CHECK.md)）    |
| `pnpm report:deps`                  | 读取依赖现状，保留所有违规明细                                                                                  |
| `pnpm test:deps`                    | 运行依赖检查工具自测                                                                                            |
| `pnpm check:baseline`               | 用 `-- --base <SHA>` 逐项检查规模、依赖及例外（[可信来源与收缩流程](docs/engineering/BASELINE.md)）             |
| `pnpm test:baseline`                | 在隔离工程中验证报告完整性、逐项收缩与例外                                                                      |
| `pnpm test`                         | 运行 shared / machine / api / web 全部单元测试与集成测试                                                        |
| `pnpm test:api` / `pnpm test:web`   | 仅运行后端（`@cloudflare/vitest-plugin`）/ 前端测试                                                             |
| `pnpm test:e2e`                     | 构建 Web 后在真实 Chromium 中验证核心旅程和 PWA 离线场景（CI `browser`）                                        |
| `pnpm deploy`                       | 执行 `pnpm build` 后运行 `wrangler deploy`                                                                      |

---

## 环境变量

> 页内保存的模型与连接器配置优先级高于环境变量；清空页内配置时平滑回退到对应环境变量。

| 变量                                                       | 必需             | 说明                                                                                                        |
| :--------------------------------------------------------- | :--------------- | :---------------------------------------------------------------------------------------------------------- |
| `APP_PASSCODE`                                             | 本地口令模式必填 | 单人登录口令                                                                                                |
| `SESSION_SECRET`                                           | 是               | ≥ 32 字节随机字符串（仅用于 HMAC 会话签名）                                                                 |
| `DATA_ENCRYPTION_KEY`                                      | 是（生产必填）   | ≥ 32 字节随机字符串（独立于会话密钥的数据加密主密钥）                                                       |
| `DATA_ENCRYPTION_KEY_ID`                                   | 否               | 当前数据加密密钥版本标识，默认 `k1`                                                                         |
| `DATA_ENCRYPTION_KEYRING`                                  | 否               | JSON 历史密钥环（如 `{"k1":"..."}`），用于轮换与旧备份                                                      |
| `ANTHROPIC_API_KEY` / `LLM_API_KEY`                        | 否               | Anthropic 或 OpenAI 兼容网关密钥；使用真实模型时配置                                                        |
| `APP_ENV`                                                  | 否               | 运行环境标识（`wrangler.jsonc` 默认 `production`）；仅显式 `development` 且 `LLM_PROVIDER=mock` 时允许 Mock |
| `LLM_PROVIDER` / `LLM_BASE_URL` / `LLM_MODEL`              | 否               | 模型供应商、端点与默认模型（支持分档覆盖）；生产环境禁用 `mock`                                             |
| `PUBLIC_SHARE_ENABLED`                                     | 否               | 是否开启 `/share/*` 交付公开分享（`wrangler.jsonc` 默认 `"false"` 关闭）                                    |
| `DAILY_TOKEN_BUDGET`                                       | 否               | 每日 Token 预算上限                                                                                         |
| `TAVILY_API_KEY`                                           | 否               | 联网搜索密钥（缺失时仍可读取已知 URL）                                                                      |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | 否               | 离线 Web Push 密钥；未配时自动降级为仅前台通知                                                              |
| `TIMEZONE`                                                 | 否               | 定时任务、双简报与 Dreaming 时区，默认 `Asia/Shanghai`                                                      |

飞书个人私聊、MCP/Skills 与 VPS Machine（`apps/machine`）均可在「设置 → 能力」页内配置；人格文件 `SOUL.md` 与「拾光外部速记」Webhook 位于「设置 → 通用」。

在「设备」点「添加专属电脑」或「添加服务器」，在目标机执行一次命令。只有专属电脑是默认工作区；服务器需要按设备指定。签名 Linux Go 安装包无需预装 Node.js，需先为实例[固定发布版本和公钥](apps/machine/go/README.md)。未配置时界面明确提示使用迁移期的 Node.js ≥ 22 脚本。SSH 入口生成供本机执行的命令，不上传 SSH 凭据。可选浏览器与虚拟桌面、自动更新和远程卸载仅在实际安装并声明对应能力后出现，详见同一运维说明。

---

## 文档导航

- [Agent 索引](AGENTS.md)（`CLAUDE.md` 引入同一份）
- [通用工程规范与权威出处索引](docs/engineering/STANDARDS.md)
- [产品定义](docs/PRODUCT.md)
- [系统架构](docs/ARCHITECTURE.md)
- [初见与记忆](docs/arch/FIRST-MEETING.md) · [交付与公开分享](docs/arch/ARTIFACTS.md) · [离线交互稿](docs/design/first-meeting.html)
- [设计体系](DESIGN.md)
- [贡献指南](CONTRIBUTING.md)

## License

尚未选择许可证。
