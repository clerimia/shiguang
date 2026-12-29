# RFC-0000：拾光（ShiGuang）总体系统架构与运行时映射

| 字段           | 值                                                                                                                                                                                |
| :------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **RFC 编号**   | `RFC-0000`                                                                                                                                                                        |
| **状态**       | Accepted                                                                                                                                                                          |
| **覆盖范围**   | `apps/api`、`apps/web`、`apps/machine`、`packages/shared`                                                                                                                         |
| **前置需求**   | [PRODUCT.md](PRODUCT.md)（User Stories `US-01` ~ `US-19`）                                                                                                                        |
| **子架构 RFC** | [RFC-0001 存储域与产物](arch/STORAGE.md) · [RFC-0002 工具面与安全门禁](arch/TOOLS.md) · [RFC-0003 Machine 多设备协议](arch/MACHINE.md) · [RFC-0004 任务编排与调度](arch/TASKS.md) |
| **更新日期**   | `2026-12-27`                                                                                                                                                                      |

> 本文关键词 **必须（MUST）**、**禁止（MUST NOT）**、**应该（SHOULD）**、**可选（MAY）** 遵循 RFC 2119 语义。前端视觉与交互约束见 [../DESIGN.md](../DESIGN.md)。

---

## 1. 摘要（Summary）

本 RFC 定义拾光（ShiGuang）作为**纯单人自部署、常驻、零打扰**个人智能体的总体四层“脑手分离”架构：以无状态 Cloudflare Worker（Hono）作为唯一公网网关，将全部有状态业务与 `@earendil-works/pi-durable` 持久运行时收敛到单个 `UserHub` Durable Object（内嵌 SQLite，**免 D1**）加 Cloudflare R2；将重执行、持久化开发环境与浏览器能力下沉至基于统一反向 WSS 协议接入的个人 `Machine` 节点与标准 MCP / Skills。

### 子架构 RFC 索引

| RFC          | 文档                                                | 关注边界                                                                                                          |
| :----------- | :-------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| **RFC-0001** | [docs/arch/STORAGE.md](arch/STORAGE.md)             | 五处隔离存储域（`Moment Stream` / `Memory` / `Vault` / `Agent Workspace` / `Artifacts`）、30KB 溢写与交付生命周期 |
| **RFC-0002** | [docs/arch/TOOLS.md](arch/TOOLS.md)                 | Core 常驻 + Deferred 延迟加载（`tool_search` / `tool_call`）、复合工具、压缩友好与审批/重放矩阵                   |
| **RFC-0003** | [docs/arch/MACHINE.md](arch/MACHINE.md)             | `Home` 常驻主电脑与 `Companion` 协管设备分层、零唤醒 WSS、标准原语与浏览器/桌面接管                               |
| **RFC-0004** | [docs/arch/TASKS.md](arch/TASKS.md)                 | 多 Channel 独立根会话、主子硬剥离编排、Fire-and-Steer、三态回流与 DO 内 Timer → Inbox → Scheduler                 |
| **RFC-0005** | [docs/arch/MOMENT-STREAM.md](arch/MOMENT-STREAM.md) | 一刻、命名线索、离线捕获与 Chat 精确引用                                                                          |
| **RFC-0006** | [Machine 接入与管理](arch/MACHINE-ONBOARDING.md)    | Home / Server / Companion、临时安装会话、Go 客户端、签名分发与发布门槛                                            |
| **RFC-0007** | [初见与记忆](arch/FIRST-MEETING.md)                 | 从初见到模型恢复、记忆写入权、独立简报通知                                                                        |
| **RFC-0008** | [交付与公开分享](arch/ARTIFACTS.md)                 | 精确引用、静态快照、隔离预览、公开授权与撤销                                                                      |

> **实现状态说明（非正式上线声明）**：RFC-0007、RFC-0008 的核心契约与前后端实现均已落地（状态为**部分实现**，公开分享默认 `PUBLIC_SHARE_ENABLED="false"` 关闭，仍存在已知缺口及待完成的真实云端/浏览器验收）；RFC-0002 工具面与实际注册工具存在名称/延迟加载差异（`HD-08`），Schema 迁移维护规则存在口径冲突（`HD-07`）。完整核对矩阵与待人工确认项见各 RFC 顶部说明与 [GitHub Issue #66](https://github.com/clerimia/shiguang/issues/66)。

---

## 2. 动机与约束（Motivation）

1. **单人自部署优先，拒绝 SaaS 复杂度**：1 个部署只服务 1 位主人与 1 个 Bot。引入多租户路由、分布式事务或独立中央关系库只会徒增延迟、一致性风险与运维负担。
2. **边缘轻大脑 + 持久化手脚（Brain vs. Hands）**：Cloudflare Durable Object 擅长低成本逻辑常驻、事务化状态存储、定时 Alarm 与休眠挂起，但不具备本地 Shell、持久代码仓库或桌面浏览器环境；而个人持有的 Linux VPS 与日常电脑天然具备持久化算力与本地登录态。
3. **静默记录与清爽连续上下文并存**：必须从物理链路与存储模型上同时保障“拾光录入零 AI 触发”、“各 Channel 根对话连续清爽且不被后台重工具日志污染”、“长耗时任务可并发隔离、支持中途纠偏且挂起零算力等待”。

---

## 3. 目标与非目标（Goals & Non-Goals）

### 目标

- **单一有状态实例**：1 个部署 = 1 个 `UserHub DO`（内嵌 SQLite）+ 1 个 R2 前缀，所有外部流量统一经 Worker 网关转发。
- **上下文与视图解耦**：严格隔离模型内部上下文（`pi_*`）与面向用户的结构化视图（`outbox`）。
- **统一运行时原语**：将主 `Chat`、一次性 `Task`、周期 `Routine`、离线 `Dreaming`、双简报与陪伴日记统一映射到 `pi-durable` 持久运行时。
- **可挂起、零算力等待的通用审批**：支持受限 MCP 与协管设备高危操作挂起休眠并原地恢复。

### 非目标

- 多租户、家庭多成员协管、群聊或公开注册。
- 独立中央数据库（D1）与多副本横向扩缩。
- 邮件发信链路（Resend / `send_email`）。
- 在边缘大脑层直接运行容器或 Shell 沙箱。

---

## 4. 详细设计（Specification）

### 4.1 四层物理拓扑

所有外部请求（包括 Moment 录入与只写 Capture Webhook、主界面交互、飞书 Webhook、R2 图片/附件/Artifact 访问、Machine 反向连接）**必须**先经无状态 Worker 网关；Durable Object **禁止**暴露公网直连地址：

```text
① 终端与通道层
  Web/PWA: Moment Stream   Web/PWA: 主交互界面          飞书个人私聊 (Channel)
  (纯记录, 不触发 AI)      (Chat/Task/Briefing/         (Webhook 事件 / 私聊回复)
                            Artifacts/Memory/Settings)
         │ HTTPS 录入            │ HTTPS / WSS                  │ Webhook / 回复
         ▼                       ▼                              ▼
② 边缘接入网关层（无状态 · Cloudflare Worker + Hono · 唯一公网入口）
  • 会话认证 (Cookie/Bearer) · 只写 Capture Webhook 令牌校验 · 飞书 Webhook 验签 · 参数校验 · SPA ASSETS
  • R2 文件/二进制 Artifact 流式读写代理 · DO Stub RPC 与 WebSocket 转发
         │ 只写不推理            │ DO Stub / WS 转发            │ (经 Worker 代理读写)
         ▼                       ▼                              │
③ 常驻大脑层（有状态单实例 · UserHub DO + @earendil-works/pi-durable）
  ┌─────────────────────┐  ┌─────────────────────────────────────────┐
  │ Moment 轻入库通道   │  │ pi-durable 持久运行时 (Bot 核心大脑)    │
  │ 仅 INSERT 即返回，  │  │ • 多 Channel 独立根 Chat (Web/飞书各一根)│
  │ 绝不唤醒 AI 推理    │  │ • Timer→Inbox→Scheduler 统一调度引擎    │
  └──────────┬──────────┘  │ • 异步/定时 Task Worker (独立子会话)    │
             │             │ • 通用挂起审批 (ToolPark + Signal)      │
             │             │ • Dreaming / 早晚双简报 / 日记 (内置)   │
             │             │ • ModelGuard (配额/熔断/探测) · Alarms  │
             │             └────────────────────┬────────────────────┘
             ▼                                  ▼
  ┌──────────────────────────────────────────────────────────────────┐
  │ DO 内嵌 SQLite (本地同步强一致 · 无需独立中央库 D1)               │
  │ Moment 轨迹 · 三层 Memory · Vault 加密行 · Chat/Task/Run         │
  │ Artifacts 元数据 · Outbox · Approvals · Briefings/Diaries · pi_* │
  └──────────────────────────────────────────────────────────────────┘
             │                                  │
             │ R2 对象读写                      │ 协议调用 (凭据不离脑)
             ▼                                  ▼
④ 对象存储与能力执行层          ┌────────────────────┐  ┌───────────────────────────┐
  Cloudflare R2 (MEDIA) ◄───────┤ MCP 工具 & Skills  │  │ Machine 多设备执行节点     │
  • stream/ · artifacts/        │ (pi-durable 原生)  │  │ Home(专属常驻) / Companion │
  • agent/ (TTL 溢写与暂存)      └────────────────────┘  └───────────────────────────┘
```

### 4.2 双存储域解耦（Model Context vs. User View）

`UserHub DO` 内部**必须**严格区分以下两类记录：

- **模型上下文（`pi_*` 对话条目）**：完整记录推理过程、工具调用参数、工具返回预览与压缩摘要，仅面向 LLM 运行时与调试诊断。
- **用户视图（`outbox`）**：仅保存面向用户渲染的结构化消息（`parts`：正文、任务卡、交付卡、审批卡、记忆变更、反问与接管卡）。单次运行的多个产出聚合于同一条用户消息，后台冗长工具日志**禁止**灌入主 `Chat` 视图。

### 4.3 多 Channel 根 `Chat`、`Task` / `Run` 与 `pi-durable` 映射

`pi-durable` 内部存在微步原语 `Task`（`GenerationTask` / `ToolTask` / `CompactionTask`）。产品层概念到 `pi-durable` 的映射**必须**遵循下表（完整调度、三态回流与操控协议见 [RFC-0004](arch/TASKS.md)）：

| 产品层概念                                 | `pi-durable` 映射                                                                                                 | 关键不变量                                                                                                                   |
| :----------------------------------------- | :---------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| **各 Channel 根 `Chat`**                   | 1 Channel ↔ 1 独立根 `Conversation`（`channel_root:<channel_id>`）                                                | 纯轻量编排大脑（Orchestrator），各端聊天流独立不混流；硬剥离 Home 文件/`exec` 与设备工具，不塞入后台工具日志                 |
| **一次性 `Task`**                          | 1 个独立子 `Conversation`（单一通用 Task Worker）                                                                 | 1 层扁平禁嵌套；隔离并发执行，支持中途 `steer / enqueue`、硬中止与 `done` 后原会话续聊（reopen）                             |
| **定时 `Task`（`once` / `cron` Routine）** | `tasks + task_triggers` 经 DO 内 Timer → Inbox → Scheduler 触发；**周期触发每次创建全新子 `Conversation`（Run）** | 防止长期复用导致上下文滚雪球；跨周期仅经 `Memory` 与上一期 `Artifact` 衔接；与一次性 Task 共享同一 Worker 与统一安全审批边界 |
| **系统节律（双简报 / 日记 / Dreaming）**   | 受保护内置定时 `Task`（`is_system = true`），共用 Timer → Inbox → Scheduler                                       | 简报可调时间，独立通知，不写聊天、不可误删；Dreaming 仍运行于专用只读/记忆隔离剖面，**禁止**回写污染主对话历史               |

**Task ↔ Channel 根会话联动契约**（完整规范见 [RFC-0004](arch/TASKS.md)）：

- **派发**：根 `Chat` 创建 `Task` 时仅传递提炼后的事实目标、预算档位（`effort`）与必要引用，**禁止**整段硬拷贝历史聊天记录；子 `Task` 按需读取 `Memory` 与关联 `Artifacts`。
- **混合分层回流与三态投递**：主动派发的后台 `Task` 终态**必须**向目标 Channel 根 Session 的 `pi-durable InboxDoc` 投递回执（忙时 `steer` mid-run 注入、闲时合批唤醒整合、审批挂起时不打断）；定时触发任务默认安静入库（`silent`），仅在有面向用户的新发现时才回流/推送。
- **非阻塞 `waiting` 透传**：子任务进入 `waiting`（待审批/反问/浏览器接管）时，交互卡片投影到目标 Channel，用户操作直连该子任务的 `ApprovalSignal` 或子 `Conversation`，**不阻塞也不唤醒**根 Session。
- **状态机**：产品层统一收敛为 5 态：`scheduled / queued`、`running`、`waiting`、`done`、`failed / cancelled`。
- **消息血缘**：每条 Outbox 消息**必须**由服务端补齐 `{ turn_id, trigger_type, trigger_source, origin_message_id, is_final }`，**禁止**信任模型输出伪造血缘字段。

### 4.4 跨通道接入（Channel）

- 采用 **1 Channel ↔ 1 独立根 Session** 架构：Web/PWA（`web`）与飞书个人私聊（`feishu`）各自维护独立的连续根 `Conversation` 与 Outbox 聊天流，不互相混流；`Moment Stream`、`Memory`、`Vault`、`Artifacts`、`Capabilities` 与全部 `Task / Schedule` 归属同一 Bot 全局共享。
- Worker 网关负责飞书 Webhook 验签、事件去重与入站格式归一化，再转发至 `UserHub DO` 对应 Channel 根 Session。
- 主动派发的后台 `Task` 默认记录 `origin_channel` 并回流原端（若用户在另一端发起 steering 可更新/抄送当前端）；用户自建定时任务通过显式可配置的 `target_channel` 决定推送去向。
- 各端 Outbox 写入后，Web 端经在线 WebSocket 与离线 Web Push（VAPID）送达，飞书端经飞书开放平台接口回传私聊回复。

### 4.5 早晚双简报与陪伴日记

- 早晚双简报与晚间陪伴日记作为受保护的系统内置定时任务（`is_system = true`）并入统一的 **Timer → Inbox → Scheduler** 引擎，支持在设置中配置生成时间与独立偏好；`/briefing` 18:00 后默认呈现晚间视图并支持按日回看与一键带入对话。
- 晚间时段衔接生成第一人称陪伴日记，落库供 `/briefing` 晚间底部与 `/tasks`「日记」分段（`/diaries/:date`）浏览、编辑与重新生成。
- 简报与日记记录运行轨迹，不自动创建交付。简报按日期和时段更新，不写 Channel；仅有新内容且通知偏好允许时发送独立通知。

### 4.6 核心子系统规范委托

为避免文档重复与漂移，按职责查阅子 RFC：

1. **五处存储域、三层 `Memory`、`Vault`、`Agent Workspace` 与 `Artifacts` 不可变版本交付**：见 [RFC-0001（STORAGE.md）](arch/STORAGE.md)。
2. **Core + Deferred 工具分层、主子硬剥离、复合 `memory`、增强读取、压缩友好契约与审批/重放矩阵**：见 [RFC-0002（TOOLS.md）](arch/TOOLS.md)。
3. **Home / Companion 设备分层、管理面 API、零唤醒反向 WSS、标准能力原语与浏览器/桌面接管**：见 [RFC-0003（MACHINE.md）](arch/MACHINE.md)。
4. **多 Channel 独立根会话、Orchestrator ↔ Task Worker 编排、Fire-and-Steer、三态回流与 Timer → Inbox → Scheduler 引擎**：见 [RFC-0004（TASKS.md）](arch/TASKS.md)。
5. **Moment Stream 的捕获、归属、时间轴与 Chat 引用**：见 [RFC-0005（MOMENT-STREAM.md）](arch/MOMENT-STREAM.md)。
6. **按用途连接自备主机、安装验证与运行权限**：见 [RFC-0006](arch/MACHINE-ONBOARDING.md)。
7. **首次启动与日常相处**：初见只协调各域，不持有密钥或配对码；PROFILE 为主动兴趣唯一来源，模型离线不阻塞记录。见 [RFC-0007](arch/FIRST-MEETING.md)。
8. **交给主人与向外分享**：主人的会话授权读写交付；公开令牌只授权读取指定快照，不能进入其他 API。Moment 本地分享不走此路径。见 [RFC-0008](arch/ARTIFACTS.md)。

---

## 5. 安全、隐私与可靠性（Security, Privacy & Reliability）

1. **零直连与统一鉴权**：Worker 网关承担 Cookie/Bearer 会话校验、飞书签名验证、Machine 令牌哈希校验与请求参数 Zod 校验；内部管理接口均设置 `Cache-Control: private, no-store`。
2. **凭据不离脑**：大模型 API Key、搜索密钥、飞书应用凭据与 `Vault` 加密资料仅存储于边缘大脑侧（经 HKDF + AES-256-GCM 加密落 DO SQLite，支持 `.dev.vars` 回退），**禁止**向任何执行节点注入。
3. **通用挂起审批（HITL）**：运行时 `beforeTool` 钩子对受限外部 MCP 工具及 `confirm_high_risk` 协管电脑上的高危操作触发 `ToolPark` + 通用 `ApprovalSignal`，使 `ToolTask` 进入零算力休眠；在 `outbox` 推送有效期默认 48 小时的审批卡，待用户确认/编辑/拒绝后携带信号原地恢复。
4. **成本与熔断保护**：`ModelGuard` 负责日 Token 预算统计、配额拦截、异常熔断与恢复探测；生产未配置模型时返回可修复状态，不使用 Mock；后台任务同样受限。
5. **契约优先**：前后端与 Machine 共享 `packages/shared` Zod Schema；任何新增接口字段**必须**先更新共享契约再改调用方。

---

## 6. 备选方案与取舍（Alternatives Considered）

| 决策点               | 选定方案                                                                            | 备选方案                                   | 取舍依据                                                                                                                  |
| :------------------- | :---------------------------------------------------------------------------------- | :----------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| **主数据库**         | `UserHub DO` 内嵌 SQLite + R2                                                       | 独立 D1 数据库                             | D1 面向多租户跨用户查询；单人实例下 DO 内嵌 SQLite 紧贴运行时，同步直读直写、单线程串行、强一致且零跨库同步，架构最轻最稳 |
| **会话模型**         | 1 Channel ↔ 1 独立根 `Chat` + 后台子 `Conversation`（`Task`），全局共享资产与任务池 | 传统多会话列表 / 全端硬合一单聊天流        | 单端内不切碎记忆；不同 Channel 语境互不混流；重活拆入后台既保并发又保根会话轻快                                           |
| **调度引擎**         | DO 内逻辑三层解耦（Timer → Inbox → Scheduler）                                      | `alarm()` 同步拉起 LLM / Cloudflare Queues | 零外部中间件即可实现幂等投递、并发上限、重叠跳过、Misfire 折叠与熔断退避（见 [RFC-0004](arch/TASKS.md)）                  |
| **在线与离线记忆**   | 共用同一套第 2 层文本记忆目录                                                       | 拆出独立“工作笔记层”                       | 避免双份存储和归并复杂度；通过乐观锁、Diff 历史与保护目录边界解决并发与安全问题                                           |
| **设备与浏览器承载** | 统一反向 WSS `Machine` 协议承载 Home / Companion / Browser                          | 独立云沙箱 + 独立托管 Browser 服务         | 详见 [RFC-0003](arch/MACHINE.md) §6：单人场景运维减半，兼容 NAT 后个人电脑并支持零唤醒保活                                |

---

## 7. 架构级验收不变量（Acceptance Invariants）

- **Moment Stream 静默性**：向时间流写入文字、多图、语音、文件、链接、标签、线索、执行异步 SSRF 安全链接预览或调用只写 Capture Webhook 时，不创建模型调用、不触发 `GenerationTask`、不向 `outbox` 写入 AI 消息。
- **单实例强一致**：全部业务状态仅依赖 `UserHub DO` SQLite 与 R2，无 D1 绑定即可完整部署与运行集成测试。
- **跨端隔离与路由一致性**：各 Channel 根对话互不混流，全局资产与任务库一致可见；断线重连后客户端经 Outbox 恢复完整视图且消息血缘字段齐全；任务按 `origin_channel` / `target_channel` 准确回流。
- **挂起可恢复**：审批挂起与 DO 休眠后，收到审批信号能准确恢复原 `ToolTask`，超时未批自动失效不执行副作用。

### 上线前设计评审 · 2026-12-27

本轮评审对照 `8f77694` 的实现和新协议。以下五项已修订设计，**不是测试通过记录**。必须在实现后逐条取得证据，不能以交互稿代替。前两项涉及现有权限边界，优先验证。

| 复现场景                         | 放行条件                                                           | 规范                                   |
| -------------------------------- | ------------------------------------------------------------------ | -------------------------------------- |
| 导入整理入队，DO 重启后再领取    | 只获得整理工具；原件引用失效时失败，不扩大权限                     | [初见与记忆](arch/FIRST-MEETING.md)    |
| 主人选服务器 A，模型填入 B 的 ID | 即便 B 在线，读取、执行、交付拉取都不发往 B                        | [设备接入](arch/MACHINE-ONBOARDING.md) |
| 首次创建分享的请求延迟到撤销之后 | 旧请求冲突，已撤销的版本仍不可匿名访问                             | [公开分享](arch/ARTIFACTS.md)          |
| 以 v1 派发任务，排队时已有更新   | 输入仍是 v1；旧预期头不能覆盖新版本，回执指向实际提交版            | [任务](arch/TASKS.md)                  |
| 模型跨多个计划周期不可用         | 无密钥不积压；临时故障恢复后只领取宽限期内最近一次，审批计时不停止 | [任务调度](arch/TASKS.md)              |
