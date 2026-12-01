# 当前架构与实现说明

本文描述 **仓库里实际运行的 MVP**，不是理想终态。产品需求见 [PRD-MVP.md](PRD-MVP.md)，原始高层设计见 [HLD-MVP.md](HLD-MVP.md)；两者的差异集中在文末的“与 HLD 的偏差”。

## 1. 目标与非目标

**目标**

- 单人、常驻、零打扰：捕获不需要模型参与，模型输出不阻塞用户操作。
- 一条连续的主对话；长活进入独立的后台任务会话。
- 记忆可读、可改、可追溯；夜间整理不打扰。
- 所有外部副作用都需要用户明确批准。
- 在本地无任何 API Key 的情况下也能跑通完整流程。

**非目标（MVP）**

- 多用户、注册、团队空间。
- 高并发多租户隔离。
- 逐 token 流式渲染。
- 完整的离线 PWA 能力。

## 2. 运行时拓扑

```
Browser
  ├─ REST /api/*  ──────────► Worker (Hono)
  └─ WSS /ws ───────────────► Worker ──► UserHub DO (WebSocket hibernation)
                                          │
                                          ├─ SQLite (corridor, sessions, inbox, outbox,
                                          │          timers, memory, approvals, traces)
                                          ├─ Agent runner ──► LLM adapter
                                          ├─ Alarms ──► timers / routines / Dreaming
                                          └─ Workflow bindings (optional)

R2: media/<uuid>.<ext>
```

- `apps/api/src/index.ts`：`/api/*` 与 `/ws` 交给 Hono；其余请求交给 `ASSETS`，SPA 路由回退到 `index.html`。
- `apps/api/src/durable/user-hub.ts`：唯一业务 Durable Object，固定用 `idFromName("owner")` 获取。
- DO 使用 SQLite 存储；`ctx.blockConcurrencyWhile` 在构造时执行迁移、种子、FTS 探测、卡住事件重置与下一次 alarm 安排。

### 2.1 常驻智能体（Always-on Agent）原语

拾光的运行模型对应 Anthropic《Building always-on agents》的循环：事件进入 Inbox，Worker 取走并开启一次 run，run 读取 Memory、在 Permissions 内行动，结果写入 Outbox，Timers 负责下一次唤醒。完整映射见 [ALWAYS-ON-AGENT.md](ALWAYS-ON-AGENT.md)。

| 原语         | 本仓库实现                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------- |
| Event Inbox  | `event_inbox` + HTTP handler 落库 + `kick` 唤醒；`drainSession` 批量取事件，失败重试           |
| Timers       | `timers`（follow-up / schedule）+ `routines`（cron）+ DO alarm 作为 scheduler                  |
| Worker / Run | `drainSession` 串行、`runAgent` 工具循环、`run_traces` 审计                                    |
| Memory       | `memory_files` + `memory_revisions`；`MEMORY.md` 索引、`instructions/` 行为准则、Dreaming 整理 |
| Permissions  | `approvals` + `defer_approval_form`；Tier 2 工具挂起，用户决定以事件回到 Inbox                 |
| Outbox       | `outbox` 表 + WSS 广播 / 历史补齐；主对话与任务分频道                                          |

「透明视界」页面直接展示这六个原语的实时状态（含待审批列表），因此架构不是隐含约定，而是界面的一部分。

## 3. 数据模型

| 表                  | 用途                                                                        |
| ------------------- | --------------------------------------------------------------------------- |
| `settings`          | 键值设置：Dreaming 水位、下次运行时间等                                     |
| `companion`         | 单一助手档案：名字、安静模式、简报时间                                      |
| `corridor_atoms`    | 回廊根记录与线索回复；软删除；`handed_off_at` 标记已移交                    |
| `corridor_fts`      | FTS5 trigram 虚拟表；平台不支持时退化为普通表 + `LIKE`                      |
| `sessions`          | 主对话、任务、例程运行、Dreaming；状态与 workflow id                        |
| `session_messages`  | 模型、用户、工具消息（JSON 内容）                                           |
| `event_inbox`       | 待处理事件；幂等键、状态、重试次数、payload                                 |
| `outbox`            | 待投递卡片；频道、渲染类型、payload、投递状态                               |
| `routines`          | cron 定时任务与 `next_run_at`                                               |
| `timers`            | 跟进与日程；alarm 消费                                                      |
| `memory_files`      | Markdown 记忆、版本号、更新者                                               |
| `memory_revisions`  | 每次记忆写入的前后内容与来源 run                                            |
| `run_traces`        | Agent 运行审计：触发源、批大小、耗时、token、结果                           |
| `approvals`         | Tier 2 审批：工具、参数、状态、tool_call_id、过期时间；Inspector 展示待审批 |
| `schema_migrations` | 迁移版本记录（DO SQLite 对 `PRAGMA user_version` 返回 `SQLITE_AUTH`）       |

SQLite 内时间统一为 epoch ms；API 边界转为 ISO 字符串。ID 为带前缀的 UUID。

## 4. 关键流程

### 4.1 回廊捕获（同步、零 Agent）

`POST /api/corridor/atoms` → 校验 → `createCorridorAtom` → 写 `corridor_atoms` + FTS → 返回 `201`。

不进入 Event Inbox，不调用模型。编辑、软删除、回复同理。图片先经 `POST /api/media/upload` 写入 R2，再以 `image_r2_key` 引用。

### 4.2 主对话发送（异步 202）

`POST /api/chat/send`：

1. 生成幂等键，写入 `event_inbox`（`chat.message` 或 `handoff`）。
2. 写入一条用户消息（用户未补充文字时，显示“想和你聊聊这 N 条回廊记录。”）。
3. 标记相关回廊记录已移交。
4. `kick("main")` 触发后台 drain。
5. 立即返回 `202 { accepted, event_id, session_id }`。

前端乐观追加用户气泡；模型回复通过 Outbox + WSS 到达，断线时由 `GET /api/chat/history` 补齐。

### 4.3 Agent 运行

`drainSession(sessionId)`：

1. 从 Inbox 取该会话的待处理事件并标记 `processing`。
2. 若是 Dreaming，走 Gather → Reflect → Commit。
3. 否则执行 `runAgent`：组装系统提示（当前时间、会话类型、行为准则、`MEMORY.md`、活跃任务、事件说明），进入最多 6 步的工具循环。
4. 工具结果回写会话消息与步骤；`send_message` / 文本进入 Outbox；`send_email` 生成审批并终止；`stay_silent` 静默终止。
5. 写入 `run_traces`，同步任务卡片，重排 alarm。

同一会话通过 Promise 链串行；不同会话可并行。事件在成功后才标记 `done`，失败记录次数并留待重试/重置。

### 4.4 任务

- 用户或 Agent 创建 `sessions.kind = task` 的记录，初始状态 `running`。
- 有 Workflow 绑定时，`TaskWorkflow` 以 `sessionId` 启动，步骤调用 `hub.runSessionNow`；无绑定时在 DO 内联 enqueue + kick。
- 任务有自己的 Outbox 频道 `task:<id>`，因此不会混入主对话。
- 任务详情页可追加消息（`task.reply`）、中止任务；步骤与消息实时更新。
- 每次状态变化会更新主对话中的 `task_portal_card` payload 并广播。

### 4.5 定时任务、跟进与 alarm

- 例程以 cron 表达式保存，`next_run_at` 由 Croner 按 `TIMEZONE` 计算。
- alarm 到达时处理：审批过期、到期跟进、到期例程、03:00 Dreaming、卡住事件重置，然后安排下一次 alarm。
- 例程触发会创建新的任务会话，并以 `routine_run` 类型运行；无实际产出时允许静默。

### 4.6 Dreaming

- 每天 03:00（或手动触发）创建 `dreaming` 会话。
- Gather：读取上次水位之后的回廊、任务结论与现有记忆路径。
- Reflect：模型返回严格 JSON（最多 6 个写入/删除操作，可选晨间简报）；Mock 返回空操作。
- Commit：路径经过安全校验，跳过 `instructions/`，写入 `memory_files` + `memory_revisions`，更新水位，记录 trace，广播 `dreaming.completed`。
- 若有简报，生成 `briefing_card` 投递到主对话。

### 4.7 审批

`send_email` 调用 `createApproval` 并投递 `defer_approval_form`。用户可编辑字段后批准或拒绝；批准写入 `approval.resolved` 事件，恢复原会话运行并执行工具。超过 48 小时自动过期。

## 5. 实时协议

WSS `/ws` 由 DO 持有，使用 hibernation API。帧契约在 `packages/shared/src/contracts.ts`：

- `outbox.message`：新卡片；主对话直接追加查询缓存，任务频道触发失效。
- `task.status_update`：任务状态与最近步骤。
- `dreaming.completed`：记忆与视界失效重取。
- `chat.stream_delta`：已定义，MVP 暂未逐 token 发送。
- `ping`：保活。

前端 `RealtimeProvider` 指数退避重连；重连成功后失效全部查询，避免断线期间的数据空洞。

## 6. 认证与安全

- 单一 `APP_PASSCODE` 登录，HMAC 签名 Cookie（`shiguang_session`，HttpOnly、SameSite=Lax、30 天），同时也接受 Bearer。
- 除 `/api/auth/login` 外，所有 `/api/*` 与 `/ws` 都要通过认证中间件。
- 统一安全响应头；媒体读取也走鉴权。
- `safeMemoryPath` 阻止越界路径；核心记忆文件不可删除。
- 邮件、搜索、网页读取均有超时；网页读取限制 2MB。

## 7. 与 HLD 的偏差

| HLD                                    | 当前实现                                           | 原因                                             |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------------ |
| 重任务全部由 Workflows 编排            | Workflows **可选**；无绑定时在 DO 内联运行         | 让 Free 计划与本地环境可运行，同时保留 Paid 路径 |
| Dreaming 分为 Load / Reflect / Commit  | Load 合并进 Gather                                 | MVP 数据量小，减少一次序列化与 RPC               |
| 任务 Agent 循环在 Workflow 中          | 循环在 DO 的 `runAgent`，Workflow 只负责调度与会话 | 复用同一 runner，避免两套状态机                  |
| 仅 `GET /api/chat/history` 返回 Outbox | 额外返回 `user_messages`                           | 主对话没有会话消息接口，用户消息需与卡片合并渲染 |
| 任务由 Agent 创建                      | 额外提供 `POST /api/tasks`                         | 任务页需要手动创建入口                           |
| 审批仅存在于 Outbox payload            | 增加 `approvals` 表与 `tool_call_id`               | 需要状态机、幂等恢复与过期处理                   |
| 未定义 FTS 降级                        | trigram FTS5，失败回退 `LIKE`                      | 兼容 DO SQLite 能力差异与中文短查询              |

## 8. 失败模式与边界

- **模型不可用**：回退 Mock 或记录失败 trace；用户消息不会丢失，可在 Inbox 重试。
- **WSS 断线**：不影响写入；重连后全量失效查询。Outbox 在有连接时标记 sent，无连接时保持 pending 供历史接口读取。
- **DO 重启**：`blockConcurrencyWhile` 重置 processing 状态；alarm 重新安排。
- **内存/长任务**：内联模式受 DO 生命周期限制；生产长任务建议启用 Workflows。
- **搜索**：中文 1–2 字查询不走 FTS，自动使用 `LIKE`。

## 9. 测试策略

- API 集成测试在 Miniflare 中调用真实 Worker 与 DO，覆盖跨层契约，而不是 mock 仓储。
- 共享契约测试验证 Zod 边界。
- 前端测试覆盖纯展示/日期逻辑；组件交互尚未引入 Testing Library。
- 测试固定使用 Mock LLM 与内联工作流，保证无网络、无账号即可运行。
