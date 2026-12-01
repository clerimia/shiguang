# 《拾光（ShiGuang）》MVP 概要架构设计（HLD）

- **文档版本**：v2.1（MVP 概要设计 + 第二轮迭代：产出协议与统一事情）
- **架构范围**：对应《拾光 MVP 产品需求文档（10 条核心 User Stories）》，以及第二轮迭代新增的产出协议与统一事情需求
- **架构模式**：薄客户端（Thin Client） + Cloudflare 边缘重服务端（控制面、状态总线与全量个人存储）
- **当前实现**：见 [ARCHITECTURE.md](ARCHITECTURE.md)；本文是高层设计，不追求与代码逐行对应

---

## 1. 总体物理拓扑架构

MVP 阶段全部跑在单一云平台（Cloudflare）的免费/轻量托管基础设施上，不引入独立 VPS 机器与外部数据库，以最低复杂度支撑 Always-on 异步闭环：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. 薄客户端 (Web / PWA)                                                  │
│    • 极速本地乐观上屏 (<200ms) + 关键词搜索交互                          │
│    • 持久 WebSocket 接收推送 + 自定义 Outbox 卡片渲染器                  │
└────────────────────────────────────▲────────────────────────────────────┘
                                     │ HTTPS (REST) / WSS (实时双向流)
┌────────────────────────────────────▼────────────────────────────────────┐
│ 2. Cloudflare 边缘重服务端                                               │
│                                                                         │
│  [Gateway 层] (无状态入口：身份鉴权、请求校验、路由分发、WS 握手升级)     │
│         │                                                               │
│         ├──► [直写型 Handlers] (登录、图片直传 R2、时光回廊 CRUD)          │
│         │           └─ 直接读写 UserHub 存储并立即返回 (不唤醒 Agent)     │
│         │                                                               │
│         └──► [事件型 Handlers] (聊天、Hand-off、审批回执、定时触发)       │
│                     └─ 写入 Inbox 后立即返回 202 (Fast Ack)              │
│                                    │                                    │
│                                    ▼                                    │
│  [UserHub Durable Object] (单用户唯一有状态协调中心 · 内嵌 SQLite 全库)   │
│    ├─ 个人全量数据：时光回廊 / 统一 Sessions / Routines / 记忆 .md 表     │
│    ├─ 调度原语总线：Event Inbox / Timers(联动 Alarms) / Outbox / 并发锁   │
│    ├─ 轻执行引擎：主聊天轻量 Run (DO Fiber，快问快答与在线流式)            │
│    └─ 门控与出站：Permission 策略拦截 / WebSocket 推送与 Dispatcher      │
│                                    │                                    │
│                                    ▼ (按 session_id 派发长/多步 Run)     │
│  [Cloudflare Workflows] (异步持久化引擎 · 并发跑《任务》与 Dreaming)       │
│    └─ 独立并发不阻塞主聊天；支持步进容错重试、外部工具调用与休眠等待审批    │
│                                                                         │
│  [Cloudflare R2] (对象存储：仅存放时光回廊上传的原始图片附件)             │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 核心架构模块职责详述

### 2.1 薄客户端（Thin Client）

- **职责边界**：仅负责界面交互、本地乐观渲染、媒体采集上传、以及基于后端下发的结构化组件协议渲染出多样式卡片，**不持有任何业务调度逻辑与长期推理状态**。
- **核心能力**：
  - 时光回廊保持 100% 纯净渲染，不订阅也不渲染 AI 主动气泡；
  - 维护一条与服务端 `UserHub DO` 相连的 WebSocket 长连接，支持断线自动重连并按消息游标向 Outbox 补拉漏掉的推送。

### 2.2 Gateway（API 网关）

- **角色定位**：整个服务端唯一对外暴露的无状态 HTTP/WebSocket 入口层。
- **与 Handlers 的关系**：Gateway **不直接读写业务数据，也不直接触发大模型**，它负责所有进入流量之前的横切校验（Cookie/JWT 身份认证、单用户权限检查、请求体基础格式合法性校验、CORS 与基础限流），校验通过后按 URL 前缀将请求路由分发给对应的 **Handler** 或升级为连向 `UserHub DO` 的 **WebSocket 连接**。

### 2.3 Handlers（业务处理与事件接入端）

根据“是否触发 Agent Loop”严格拆分为两类职责完全不同的 Handler：

1. **同步直写型 Handlers**：
   - 负责登录登出、图片上传 R2 代理/签名、以及**时光回廊的全量读写改删与 FTS 搜索**。
   - **核心约束**：处理时光回廊请求时，Handler 直接调用 `UserHub DO` 接口写入 SQLite 并**立即返回 `200 OK` / `201 Created`**。**绝对不向 `Event Inbox` 投递事件**，保证日常记录 0 Token 消耗、零阻塞。
2. **异步事件型 Handlers**：
   - 负责接收主对话输入、多 Thread Hand-off 移交请求、以及用户的 `defer` 审批结果提交。
   - **核心约束**：不等待大模型生成完才响应 HTTP。Handler 仅负责把请求标准化为事件（附带幂等键 `idempotency_key`），写入 `UserHub DO` 的 `Event Inbox` 后唤醒调度器，**立即返回 `202 Accepted`（Fast Ack）**，所有后续结果通过异步通道推送。

### 2.4 Event Inbox & Worker（调度总线与并发 Run 执行模型）

严格遵循 Always-on Agent 最佳实践，结合多任务并发需求设计如下：

- **四大核心原则**：
  1. **Fast Ack**：事件进入即落库响应，HTTP 链路不挂起；
  2. **Inbox as Source of Truth**：所有唤醒需求先写入持久化 `event_inbox` 表（利用 `idempotency_key` 唯一约束丢弃重复事件，标记为 `dropped`）；
  3. **同 Session 单活串行 + Batching（批处理）**：同一个 `target_session_id` 在同一时刻最多只允许 **1 个活跃 Worker Run**。若该 Session 正在运行，新到达的同 Session 事件留在 Inbox 排队；当前 Run 结束后再把积压的 `pending` 事件一次性批量取出处理，防止对话乱序；
  4. **跨 Session 真并发**：`main_chat`（主对话）、多个《任务》（`task:<id>`）、周期执行实例（`routine_run`）以及 `dreaming` 拥有各自独立的 `session_id` 锁，**互不阻塞**。
- **Run 的轻重分级执行**：
  - **轻量快速 Run（`main_chat` 常规问答/轻 Hand-off）**：直接在 `UserHub DO` 内部启动持久化 Fiber 执行，响应极快且在线时可直接向 WebSocket 边吐字边落盘；
  - **重型长耗时 Run（并发《任务》、`Dreaming`）**：由 `UserHub DO` 派发给 **Cloudflare Workflows** 执行独立并发实例。Workflow 每步自带失败自动重试与持久化备忘，完全不占用 DO 有限的内存，跑完或中途产生重要结论时通过 RPC 回调 `UserHub DO` 写入 Outbox。

### 2.5 Timers + Scheduler（定时与自主跟进调度器）

- **角色分工**：
  - **`Timers`（持久数据表）**：存储两类定时记录——**`follow_up`（Agent 调用工具自主设定的单次事后跟进闹钟）** 与 **`schedule`（用户在任务页配置的周期性定时规则）**。
  - **`Scheduler`（调度驱动层）**：依托 DO 原生调度器（Alarms / Agents SDK Scheduler）在到期时间准时唤醒休眠中的 `UserHub DO`。
- **执行规则（轻记账、重解耦）**：
  1. 调度器唤醒后扫描到期的 `Timers`；
  2. 按类型更新定时器状态：**`follow_up` 直接标记为 `done`**；**`schedule` 计算出下一次执行时间戳并更新 `due_at`**；
  3. 生成对应的定时唤醒事件写入 `Event Inbox` 并拉起独立 Session 执行（绝不在定时器回调内部死等跑完大模型循环）；
  4. 新建的 Run 醒来后先核查用户最新时光回廊与任务进展——若发现事项已完结，则判定无需提醒并走 `Stay Silent` 退出。

### 2.6 Memory + Dreaming（裁剪版三层活记忆系统）

为避免过度工程（刻意去掉冗余 Wiki 层），记忆系统由以下三层与夜间重构机制构成：

1. **Layer 1 · `Transcripts`（底层经历事实源）**：
   - 分为三档业务权重——**高权重（时光回廊记录与 Thread 回复） > 中权重（主对话流、任务结果及用户纠偏） > 低权重（工具调用过程流水，短期保留并衰减）**。
   - 时光回廊内容对 Agent 永久只读，绝不被修改。
2. **Layer 2 · `Memory Notes` + `Instructions`（虚拟 Markdown 文件系统）**：
   - 存储在 `UserHub DO` 的 `memory_files` 表中，分为行为准则（`Instructions`：助手人设、Start Quiet 原则）与动态分类笔记（`Memory Notes`：`MEMORY.md` 总索引 + 动态分类 `.md` 文件）。
   - 前端支持直接查看、修改和删除任意 `.md` 笔记；用户修改后保存即刻刷新，下一次唤醒立即生效。
3. **Layer 3 · `Injected Context`（唤醒装配层）**：
   - 每次任意通道 Run 启动前，系统将共享稳态底座（严控 < 2,000 tokens：`Instructions` + `MEMORY.md` 索引全文 + 当前活跃任务列表）与当前通道的局部工作上下文（如 `main_chat` 最近滑动窗口 + Hand-off 包；或 `task` 专属步骤；或 `routine` 防重摘要）拼接送入模型。具体子笔记细节由 Agent 主动调用 `read_memory_file` 按需读取。
4. **Dreaming 夜间四步流水线（独立 Workflow）**：
   - **Gather**：按上次整理水位线增量捞取新事实（全量纳入高权重时光回廊 + 中权重任务结论）；
   - **Load**：读取当前 `MEMORY.md` 与现存分类目录；
   - **Reflect & Prune**：核验旧记忆是否过时或错误，修正错误、淘汰完结待办、提纯新长期规律（不抄流水账）；
   - **Commit & Diff**：更新 `memory_files`（采用 `version` 乐观锁防并发写冲突），将前后对比写入 `memory_revisions` 供 Inspector 展示；并按需生成一条晨间简报投递进 Outbox（无高价值内容则 Stay Silent）。

### 2.7 Permission（权限分级与 `defer` 挂起门控）

- **工具动作分级**：
  - **Tier 0（静默自动放行）**：内部记忆读取、时光回廊 FTS 搜索、联网搜索与网页正文只读抓取、设 Follow-up 闹钟。
  - **Tier 2（`defer` 强制挂起审批）**：MVP 锁定为涉及真实外部副作用的操作（如调用邮件服务对外发送真实邮件、或生成日程写入动作）。
- **安全凭证隔离**：外部服务的 API Key（如邮件发送密钥）统一托管在服务端环境变量中，不直接暴露给大模型提示词；只有审批放行后才由服务端代理模块执行真实请求。
- **`defer` 休眠等待与微调恢复流**：
  1. 当 Workflow 内的工具网关拦截到 Tier 2 请求时，立即往 Outbox 写入一张**可编辑交互审批卡片（`defer_approval_form`）**，随后让 Workflow 挂起进入休眠（等待期间计算资源消耗为 0）；
  2. 用户在前端卡片直接修改收件人、主题或邮件正文后提交审批；
  3. 审批请求写入 `Event Inbox` 并唤醒挂起的 Workflow，拿着用户微调后的参数完成真实调用并继续跑完任务；超期未批（如 48 小时）则自动失效中止。

### 2.8 Outbox + Dispatcher（统一出站与多样式投递）

- **Outbox 表作为出站真相源**：Agent 任何主动触达用户的消息，**均先持久化写入 `outbox` 表**再由 `Dispatcher` 分发，彻底解决断线丢消息与多端状态同步问题。
- **Run 的三种合法终态**：
  1. **`send`（投递结果）**：调用 `send` 工具往 `outbox` 写入结构化卡片并推送；
  2. **`defer`（挂起交互）**：将 `defer_approval_form` 审批卡同样写入 `outbox` 推送给用户，与正常消息共用渲染链路；
  3. **`Stay Silent`（保持静默）**：认为无需打扰时，不写入 `outbox`，仅在 `run_traces` 记录一条 `outcome = 'silent'` 审计日志。
- **Dispatcher 双模分发**：客户端在线时通过 WebSocket 实时推流渲染；客户端离线或刚重连时，支持按最后已读 ID 增量拉取 `outbox` 未送达内容。

---

## 3. 前端页面视图路由规划（MVP 精简版）

|  #  | 页面路由              | 模块名称                 | 核心交互职责                                                                         |
| :-: | :-------------------- | :----------------------- | :----------------------------------------------------------------------------------- |
|  1  | `/login`              | 登录与初始化页           | 单人口令登录；首次登录引导填写助手名与打扰模式                                       |
|  2  | `/`                   | **时光回廊**（默认首页） | 文字/图片零延迟发布、FTS 搜索、点击卡片打开 Thread 抽屉、批量勾选 Hand-off           |
|  3  | `/corridor/:rootId`   | Thread 独立详情页        | 对应某条 Root Note 的 Slack 式线性深挖视图（桌面端可同步作抽屉路由），含“移交中枢”   |
|  4  | `/chat`               | **主对话流**             | 单一连续流、Hand-off 胶囊挂载、`记忆已更新` Chip、任务传送卡、`defer` 审批卡、简报卡 |
|  5  | `/tasks`              | 《任务》与《定时任务》   | 双 Tab 切换查看后台任务列表与周期定时模板列表                                        |
|  6  | `/tasks/new`          | 新建任务/定时任务        | 快速入口与模板引导                                                                   |
|  7  | `/tasks/:id`          | 任务详情线程             | 查看可折叠步骤、人工中止正在运行的任务、在任务上下文内追问                           |
|  8  | `/tasks/routines/:id` | 定时任务详情             | 编辑周期与指令、启停开关、查看该定时任务触发的历史任务列表                           |
|  9  | `/memories`           | **活记忆空间**           | 展示核心 `MEMORY.md` 与分类 `.md` 文件目录，支持直接阅读、编辑与删除                 |
| 10  | `/inspector`          | **透明视界（毕设专用）** | 查看 Inbox / Timers / Outbox / Run 轨迹；一键手动触发 Dreaming 并查看 Markdown Diff  |

---

## 4. API 接口与实时通信协议设计

### 4.1 通用协议约定

- **鉴权机制**：除 `/api/auth/login` 外，所有 `/api/*` 与 `/ws` 请求均需携带有效 HttpOnly Session Cookie（或 `Authorization: Bearer <token>`），由 Gateway 统一校验；未认证统一返回 `401 Unauthorized`。
- **响应状态码语义**：
  - 同步直写/查询接口：成功返回 `200 OK` 或 `201 Created`；
  - 触发 Agent 异步处理接口：入队 Inbox 成功立即返回 **`202 Accepted`**（含 `event_id` 与目标 `session_id`）。
- **统一错误格式**：`{ "error": { "code": "STRING_CODE", "message": "可读错误描述" } }`。

---

### 4.2 REST API 端点契约

#### A. 认证、初始化与媒体（同步）

| Method & Path            | 请求核心参数 / Body                                                 | 响应核心字段                                                     | 说明                       |
| :----------------------- | :------------------------------------------------------------------ | :--------------------------------------------------------------- | :------------------------- |
| `POST /api/auth/login`   | `{ passcode }`                                                      | `{ user: { id }, needs_onboarding }`                             | 校验口令签发登录态         |
| `POST /api/auth/logout`  | —                                                                   | `{ ok: true }`                                                   | 清除会话 Cookie            |
| `GET /api/companion`     | —                                                                   | `{ name, avatar_url, focus_areas[], quiet_mode, briefing_time }` | 获取助手人设与配置         |
| `PUT /api/companion`     | `{ name?, avatar_url?, focus_areas?, quiet_mode?, briefing_time? }` | 更新后的配置对象                                                 | 初始化保存或后续修改       |
| `POST /api/media/upload` | `multipart/form-data` (`file`)                                      | `{ r2_key, url, width, height }`                                 | 图片上传至 R2 返回访问 Key |

#### B. 时光回廊（直写 Handler · 绝不唤醒 Agent）

| Method & Path                              | 请求核心参数 / Body              | 响应核心字段                                                                                       | 说明                             |
| :----------------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------- |
| `GET /api/corridor/atoms`                  | Query: `q?`, `cursor?`, `limit?` | `{ items: [{ id, content, image_url, reply_count, is_handoff_linked, created_at }], next_cursor }` | 主时间流分页与 FTS5 关键词检索   |
| `POST /api/corridor/atoms`                 | `{ content, image_r2_key? }`     | `{ item }` (`201`)                                                                                 | 创建 Root Note，直写 SQLite 秒回 |
| `PATCH /api/corridor/atoms/:id`            | `{ content }`                    | `{ item }` (`200`)                                                                                 | 编辑 Root Note 或单条 Reply      |
| `DELETE /api/corridor/atoms/:id`           | —                                | `{ ok: true }` (`200`)                                                                             | 软删除并同步清理 FTS5 与记忆引用 |
| `GET /api/corridor/atoms/:rootId/replies`  | —                                | `{ root: {...}, replies: [{ id, root_id, content, image_url, created_at }] }`                      | 获取完整 Thread                  |
| `POST /api/corridor/atoms/:rootId/replies` | `{ content, image_r2_key? }`     | `{ item }` (`201`)                                                                                 | 向指定 Thread 追加回复           |

#### C. 主对话、Hand-off 与审批（事件型 Handler · 返回 202）

| Method & Path                             | 请求核心参数 / Body                                           | 响应核心字段                                               | 说明                                                                                     |
| :---------------------------------------- | :------------------------------------------------------------ | :--------------------------------------------------------- | :--------------------------------------------------------------------------------------- |
| `GET /api/chat/history`                   | Query: `cursor?`, `limit?`, `since_outbox_id?`                | `{ messages: [OutboxCard...], next_cursor }`               | 拉取主对话历史或断线增量补拉                                                             |
| `POST /api/chat/send`                     | `{ text?, handoff_root_ids?: string[] }`                      | `{ accepted: true, event_id, session_id: "main" }` (`202`) | 发送对话或批量 Hand-off 移交（服务端自动组装选中 Thread + 前后 2h 回廊切片打包进 Inbox） |
| `POST /api/approvals/:approvalId/resolve` | `{ decision: "approve" \| "reject", edited_params?: object }` | `{ accepted: true, workflow_id }` (`202`)                  | 提交 `defer` 卡片微调参数与审批决定，写入 Inbox 唤醒挂起的 Workflow                      |

#### D. 《任务》与《定时任务》管理

| Method & Path                | 请求核心参数 / Body                         | 响应核心字段                                                                              | 说明                                             |
| :--------------------------- | :------------------------------------------ | :---------------------------------------------------------------------------------------- | :----------------------------------------------- |
| `GET /api/tasks`             | Query: `status?`                            | `{ tasks: [{ id, title, status, routine_id, created_at, updated_at }] }`                  | 获取后台任务列表                                 |
| `GET /api/tasks/:id`         | —                                           | `{ task, steps: [{ step_name, status, detail, created_at }], messages: [OutboxCard...] }` | 查看任务详情、可折叠步骤及对话流                 |
| `POST /api/tasks/:id/reply`  | `{ text }`                                  | `{ accepted: true, event_id }` (`202`)                                                    | 在某任务线程内继续追问或补充指示                 |
| `POST /api/tasks/:id/cancel` | —                                           | `{ ok: true, status: "cancelled" }` (`200`)                                               | 中止正在运行或挂起等待的 Workflow                |
| `GET /api/routines`          | —                                           | `{ routines: [{ id, title, prompt, cron_expr, enabled, next_run_at }] }`                  | 获取周期定时任务列表                             |
| `POST /api/routines`         | `{ title, prompt, cron_expr }`              | `{ routine }` (`201`)                                                                     | 创建新周期任务并联动注册 Scheduler               |
| `PATCH /api/routines/:id`    | `{ title?, prompt?, cron_expr?, enabled? }` | `{ routine }` (`200`)                                                                     | 修改指令、时间或启停开关                         |
| `DELETE /api/routines/:id`   | —                                           | `{ ok: true }` (`200`)                                                                    | 删除模板并取消对应 Scheduler（保留历史任务记录） |

#### E. 活记忆与 Inspector（毕设专用）

| Method & Path                          | 请求核心参数 / Body                      | 响应核心字段                                                                                  | 说明                                           |
| :------------------------------------- | :--------------------------------------- | :-------------------------------------------------------------------------------------------- | :--------------------------------------------- |
| `GET /api/memories`                    | —                                        | `{ core_index_path: "MEMORY.md", folders: [{ name, files: [{ path, title, updated_at }] }] }` | 获取动态分类 Markdown 记忆树                   |
| `GET /api/memories/file`               | Query: `path`                            | `{ path, title, content_md, version, updated_by, updated_at, revisions: [...] }`              | 读取具体 `.md` 正文与历史修订记录              |
| `PUT /api/memories/file`               | `{ path, content_md, expected_version }` | `{ file }` (`200` / 冲突返 `409`)                                                             | 用户手动编辑记忆（乐观锁校验，立即生效）       |
| `DELETE /api/memories/file`            | Query: `path`                            | `{ ok: true }` (`200`)                                                                        | 删除记忆文件                                   |
| `GET /api/inspector/overview`          | Query: `limit?`                          | `{ inbox_recent, active_timers, outbox_recent, run_traces, latest_dreaming_diffs }`           | 获取五原语状态、耗时/Token 统计及最新记忆 Diff |
| `POST /api/inspector/dreaming/trigger` | —                                        | `{ accepted: true, workflow_id }` (`202`)                                                     | 手动一键触发一次 DreamingWorkflow              |

---

### 4.3 实时通信通道协议（`WSS /ws`）

客户端登录后建立持久 WebSocket 连接至 `UserHub DO`，服务端向前端推送以下 JSON 帧：

- **`chat.stream_delta`**（仅当用户在 `/chat` 在线等待主对话快速 Run 吐字时平滑渲染）：

  `{ type: "chat.stream_delta", run_id, delta_text }`

- **`outbox.message`**（Outbox 持久化落盘后的正式消息推送，覆盖并固化所有内容形态）：

  `{ type: "outbox.message", message: OutboxMessage }`

- **`task.status_update`**（后台任务状态迁移或步骤推进实时通知）：

  `{ type: "task.status_update", task_id, status, latest_step? }`

- **`dreaming.completed`**（Inspector 实时刷新最新记忆 Diff）：

  `{ type: "dreaming.completed", run_id, changed_files_count }`

---

### 4.4 出站消息协议（`OutboxMessage` 与 part）

每一条写入 `outbox` 表并由 Dispatcher 发往客户端的消息遵循统一信封结构：

`{ id, target_channel: "chat" | "task:<id>" | "setup:<id>", parts: Part[], lineage, notified, dispatch_status, created_at }`

**一次运行 = 一条用户可见消息 = 若干 part**。用户读到的是一段连贯的回应（文字、任务卡、审批卡、记忆更新连续出现），而不是多个独立气泡。

`Part` 是判别联合，按 `type` 分发渲染：

1. **`type = "text"`**（文字）：`{ text: string, source_thread_ids?: string[] }`
2. **`type = "task_status"`**（任务传送门）：`{ task_id, title, status, summary }`
3. **`type = "approval_request"`**（可编辑交互审批）：`{ approval_id, workflow_id, tool_name, status, expires_at, editable_fields[] }`
4. **`type = "briefing"`**（晨间微光简报）：`{ date, highlights[], pending_reminders[] }`
5. **`type = "memory_update"`**（记忆已更新）：`{ paths[] }`
6. **`type = "question"`**（助手反问）：`{ text, options? }`

未知 part 类型降级为纯文本，不让整条消息渲染失败。

**血缘（`lineage`）**随消息一起落库，让消息可回溯来路：

`{ turn_id, trigger_type, trigger_source, origin_message_id, is_final }`

回合标识 `turn_id` 串联派生关系：主对话里每条用户消息开启一个回合，派生的任务继承该回合，任务结果回注时携带同一个 `turn_id`，前端据此把它放回那次提问附近。血缘由运行时补齐，不进工具参数，模型无法伪造。

---

## 5. 核心端到端链路流转

### 链路 1：时光回廊零延迟捕获（Zero-Agent Wakeup）

1. 用户在 `/` 输入文字或上传图片（图片先经 `/api/media/upload` 直传 R2 获取 `r2_key`）。
2. 客户端本地立即乐观渲染卡片，同时发起 `POST /api/corridor/atoms`。
3. Gateway 鉴权后路由至直写 Handler → 调用 `UserHub DO` 写入 `corridor_atoms` 与 `corridor_fts` → **<200ms 返回 `201`**。全程不触碰 `event_inbox`。

### 链路 2：多 Thread Hand-off → 并发《任务》 → `defer` 挂起与微调发送

1. 用户勾选 2 条 Thread 点击移交，跳转到 `/chat` 并输入“整理成总结发邮件给导师”。
2. 客户端调 `POST /api/chat/send`，服务端将选中 Thread 时序 + 前后各 2 小时回廊切片摘要一并打包写入 `event_inbox(target_session_id='main')`，立即返回 `202`。
3. 主聊天 Run 醒来判断涉及多步汇总与发邮件，创建一个 `task_01` 并拉起并发的 `TaskWorkflow`，同时往 Outbox 写入 `task_portal_card` 推回主对话；**此时主对话立刻释放锁，用户可正常继续在主对话聊别的事**。
4. `TaskWorkflow` 整理完正文后调用 `send_email` 工具（Tier 2），权限钩子拦截并向 Outbox 推一张 `defer_approval_form`（包含可编辑的 `to` / `subject` / `body`），随后 Workflow 挂起进入 **0 算力休眠等待**。
5. 用户在卡片修改邮件正文后点击允许 → `POST /api/approvals/:id/resolve` 写入 `event_inbox` 唤醒 Workflow → 服务端注入密钥完成真实发送 → `TaskWorkflow` 结束并往主对话投递结果总结卡。

### 链路 3：Timer 到期触发 Dreaming 与 Stay Silent 判定

1. 凌晨 `Scheduler` 触发（或用户在 `/inspector` 手动点击 `POST /api/inspector/dreaming/trigger`），写入 `event_inbox` 拉起 `DreamingWorkflow`。
2. Workflow 增量拉取水位线后的高权重时光回廊与中权重任务结论 → 对照现有 `memory_files` 核验修正、更新 `MEMORY.md` 索引并记录 `memory_revisions` Diff。
3. 若发现当天有值得次日关注的未了事宜，往 Outbox 投递一张 `briefing_card`；若无新记录且无高价值变化，直接记录 `run_traces.outcome = 'silent'` 结束休眠，不发噪音消息。

---

## 6. 核心逻辑数据模型总览（UserHub DO 内嵌 SQLite · 8 张核心表）

|   #   | 表名                                | 所属模块     | 核心字段与关系说明                                                                                                                                                                                                                                                                 |
| :---: | :---------------------------------- | :----------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | `corridor_atoms` (+ `corridor_fts`) | 时光回廊     | `id` (PK), `root_id` (NULL 为 Root Note，非空指向父 Root 构成 Thread), `content`, `image_r2_key`, `deleted_at`, `created_at`；配合 FTS5 虚表实现全文检索                                                                                                                           |
| **2** | `routines`                          | 定时器       | `id` (PK), `title`, `prompt`, `crons_json` (多时段), `times_json` (展示用 HH:mm), `timezone`, `status` (`active`/`paused`/`ended`), `once`, `next_run_at`                                                                                                                          |
| **3** | `sessions`                          | 会话与任务   | `id` (PK), `kind` (`main_chat`/`task`/`routine_setup`/`dreaming`), `source` (任务来源), `routine_id`, `workflow_id`, `title`, `status`, `turn_id`, `origin_message_id`, `trigger_type`, `trigger_source`, `conclusion_json`, `completed_at`, `seen_at`, `created_at`, `updated_at` |
| **4** | `session_messages`                  | 会话详情     | `id` (PK), `session_id` (FK), `role`, `step_name`, `content_json`, `created_at`（统一存储对话上下文与任务中间步骤）                                                                                                                                                                |
| **5** | `event_inbox`                       | 事件总线     | `id` (PK), `idempotency_key` (UNIQUE), `target_session_id`, `event_type`, `payload_json`, `status` (`pending`                                                                                                                                                                      | `processing` | `done` | `dropped`), `created_at` |
| **6** | `outbox`                            | 出站消息     | `id` (PK), `target_channel`, `parts_json` (part 数组), `turn_id`, `trigger_type`, `trigger_source`, `origin_message_id`, `is_final`, `notified` (是否进主对话时间线), `dispatch_status` (`pending`/`sent`), `created_at`                                                           |
| **7** | `memory_files`                      | 活记忆       | `path` (PK, 如 `MEMORY.md` / `projects/thesis.md`), `folder`, `title`, `content_md`, `version` (乐观锁), `updated_by`, `updated_at`                                                                                                                                                |
| **8** | `memory_revisions` & `run_traces`   | 演化与可观测 | `memory_revisions` (`id`, `file_path`, `prev_md`, `next_md`, `source_run_id`, `created_at`)；`run_traces` (`id`, `session_id`, `trigger_source`, `batched_event_count`, `duration_ms`, `tokens_used`, `outcome` 投递结果, `production_kind` 产出质量, `created_at`)                |

---

## 7. 第二轮迭代：产出协议、统一事情与执行剖面

第一轮 MVP 把「助手交代过的事」拆在两个地方（后台任务与周期例程各一处），把「助手什么时候该打断用户」完全交给模型自觉，把每条消息的来路丢掉了。第二轮迭代收敛这三点。

### 7.1 统一任务实体

后台任务、例程运行、跟进闹钟唤醒收敛为同一类实体（`sessions.kind = 'task'`），靠 `source` 区分来路（`user_request` / `agent_delegation` / `routine_schedule` / `follow_up_timer`）。用户在一个时间线里看到「我交代过的所有事」，可按来源筛选，每件事都能追问、看结论、可重试。

会话类型因此收敛为四类：`main_chat`（主对话）/ `task`（一件事）/ `routine_setup`（例程创建会话）/ `dreaming`（夜间整理）。

### 7.2 结构化产出契约（取代规则层）

一次运行的终态产出是结构化的：

```
RunConclusion { kind: success | partial | degraded | failed, summary: string, user_facing_message?: string }
```

- `summary` 必填，进任务详情与审计。
- `user_facing_message` 可选——**它就是「要不要打扰用户」的答案**，由模型在拥有完整上下文时判断。
- 产出种类区分成功 / 部分完成 / 降级完成 / 失败。

**投递规则只有一条**：产出里有面向用户的话，就回注主对话；没有，就安静入库（仍可在《事情》列表里翻到）。

**不引入规则层配置**。早期设计曾想加一条「这条任务跑完要不要打断我」的规则，被推翻：对前沿模型，给出「什么时候该做什么」的硬规则反而降低表现；应当告诉模型目的，由模型判断。用户侧只保留一个全局安静开关。

**投递结果与产出质量是两个维度**：`outcome`（发了/静默/挂起/失败）与 `production_kind`（成功/部分/降级/失败）分列，不合并。

### 7.3 执行剖面

> 执行剖面 = 模型 + 工具集 + 上下文基线 + 成本档。

四个维度独立可配：对话用累积上下文，任务与例程用全新自包含；例程创建会话则是「对话模型 + 累积上下文 + 建例程工具」。用户可配置的只有能力维度（模型档、成本档、安静程度），不开放行为规则。

剖面定义在运行时契约层，与 agent loop 实现解耦，将来替换运行时不必重做工具契约。

### 7.4 例程创建回到对话

用户用自然语言描述需求，助手解析出频率、时间、时区与指令，**先复述确认再落地**；创建过程发生在独立会话里，不污染主对话。服务端只负责校验表达式合法性与排下次运行时间，频率校验失败时把错误回给模型让它重新解析。表单入口保留作为兜底。

例程支持多个触发时刻（展示为「每天 08:13、21:13」）；一次性例程到期后标记为「已结束」，不与「已暂停」混列。

### 7.5 记忆写入的并发安全

助手改写长期记忆前必须确认文件还是它读到的那一版：写入接受版本基线，版本已变则拒绝写入并返回当前内容让模型合并；本次运行没读过、且文件最近由用户修改时一律拒绝，要求先读。夜间整理在提交阶段按采集快照校验，版本已变的文件跳过并显式列出，留给下一轮合并。
