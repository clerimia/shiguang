# 常驻智能体（Always-on Agent）架构映射

本文以 Anthropic 的 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)（William Hu，2026-11-13）为基准，说明拾光如何实现同一套原语。文章中的五个核心原语加上 Worker/Run，正好对应本仓库的主要模块。

> 结论先行：拾光不是「给聊天机器人加个定时器」，而是文章所说的完整循环——**事件进入 Inbox → Worker 取走并开启一次 run → run 读取 Memory、在 Permissions 内行动 → 结果写入 Outbox → Timers 把下一次唤醒放回 Inbox**。本文只描述已实现的 MVP；与文章的差距列在最后一节。

---

## 1. 运行循环

```
                    ┌─────────────────────────────┐
   定时器 / 用户消息   │  Event Inbox（event_inbox）  │
   /审批回复 / 系统事件 ─►  幂等键 · 状态 · 重试次数   │
                    └──────────────┬──────────────┘
                                   │ pending
                    ┌──────────────▼──────────────┐
                    │  Worker（UserHub.drainSession）│
                    │  同一会话串行 · 批量事件 · 重试 │
                    └──────────────┬──────────────┘
                                   │ run
                    ┌──────────────▼──────────────┐
                    │  Session（sessions/messages） │
                    │  主对话 / 任务 / 例程 / Dreaming│
                    └──────┬───────────────┬──────┘
                           │               │
              ┌────────────▼───┐   ┌───────▼─────────┐
              │ Memory          │   │ Permissions      │
              │ memory_files    │   │ approvals        │
              │ + revisions     │   │ + 工具白/黑名单   │
              └────────────┬───┘   └───────┬─────────┘
                           │               │
                    ┌──────▼───────────────▼──────┐
                    │  Outbox（outbox）            │
                    │  按频道投递 · WSS / 历史补齐   │
                    └──────────────┬──────────────┘
                                   │ 用户看到结果
                                   └──► 回复成为下一条 Inbox 事件
```

一次 run 很短：读取事件 → 组装上下文 → 工具循环（最多 6 步）→ 写记忆/Outbox → 记录 trace → 休眠。没有「常驻进程」，常驻的是**状态与循环**。

---

## 2. 六个原语与代码位置

| 原语             | 文章定义                                                                                             | 拾光实现                                                                                                                             | 主要代码                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| **Event Inbox**  | 所有事件先落库，Worker 再取；去重、状态、批量                                                        | `event_inbox` 表；HTTP handler 写入并 `kick`；`drainSession` 取 pending、标记 processing、失败重试                                   | `durable/repos/inbox.ts`、`durable/user-hub.ts`、`http/routes/*`        |
| **Timers**       | follow-up（智能体给自己设的截止时间）与 schedule（用户设的周期任务）；scheduler 轮询到期项并投递事件 | `timers` 表（`kind=follow_up/schedule`）+ `routines` 表（cron 定义与 `next_run_at`）；DO alarm 充当 scheduler                        | `durable/repos/routines.ts`、`lib/cron.ts`、`durable/user-hub.ts`       |
| **Worker / Run** | 单会话同一时刻只有一个 worker；事件批量合并；崩溃可重放                                              | `drainSession` 通过 Promise 链串行；`runAgent` 是工具循环；`run_traces` 记录触发源、批大小、耗时、token、结果                        | `durable/user-hub.ts`、`agent/runner.ts`                                |
| **Memory**       | 跨 run 的 continuity；只存「查不回来」的东西；run 开始加载、结束回写                                 | `memory_files`（Markdown）+ `memory_revisions`（版本）；`MEMORY.md`、`instructions/`、notes/progress 由提示词约束；Dreaming 夜间整理 | `durable/repos/memory.ts`、`agent/dreaming.ts`、`agent/prompts.ts`      |
| **Permissions**  | 凭据代理、auto mode、deferred tool call                                                              | `approvals` 表 + `defer_approval_form` 卡片；Tier 2 工具（如 `send_email`）挂起为可编辑审批；批准/拒绝以事件回到 Inbox               | `durable/repos/approvals.ts`、`outbox.ts`、`agent/tools.ts`             |
| **Outbox**       | 不与用户同步流式输出；消息先落库，dispatcher 负责投递与节奏                                          | `outbox` 表；有 WSS 连接时推送 `outbox.message`，无连接时保持 pending，由历史接口补齐；主对话与任务分频道                            | `durable/repos/outbox.ts`、`http/routes/chat.ts`、`durable/user-hub.ts` |

### 2.1 Event Inbox

**事件来源**

| 来源                | 事件类型                        | 入口                                   |
| ------------------- | ------------------------------- | -------------------------------------- |
| 用户在主对话发消息  | `chat.message`                  | `POST /api/chat/send`                  |
| 用户带入回廊记录    | `handoff`                       | 同上（`handoff_root_ids`）             |
| 用户在任务内追问    | `task.reply`                    | `POST /api/tasks/:id/reply`            |
| 用户批准/拒绝审批   | `approval.resolved`             | `POST /api/approvals/:id/resolve`      |
| 例程到期 / 跟进到期 | `routine.due` / `follow_up.due` | DO alarm → `enqueueEvent`              |
| 手动触发 Dreaming   | `dreaming.trigger`              | `POST /api/inspector/dreaming/trigger` |

**实现要点**

- 每条事件有 `idempotency_key`，重复写入被忽略；状态为 `pending → processing → done / failed / dropped`。
- handler 只做参数校验与落库，然后 `kick(sessionId)`，HTTP 立即返回 `202`；深度校验（如提示注入）留到 run 内。
- `drainSession` 每次从 Inbox 重新读取 pending，而不是依赖内存队列；DO 重启后 `resetStuckEvents` 把 `processing` 放回 `pending`。
- 同一会话的事件会被**批量合并**：连续几条用户消息只触发一次回复。
- 同一会话同一时刻只有一个 drain 循环（Promise 链）；不同会话可并行。
- 事件成功后才标记 `done`；失败累加 `attempts`，保留待重试。

### 2.2 Timers

- **Follow-up**：Agent 在 run 中给自己设的跟进时间（`kind=follow_up`），到点后标记 `done`。
- **Schedule**：用户创建的例程（`routines`，cron + `next_run_at`），到点后推进到下一次，再创建一个 `kind=schedule` 的 timer 事件。
- Timer 不直接启动 run，只向 Inbox 投递事件；真正的执行仍由 Worker 完成。
- Scheduler 是 Durable Object 的 alarm：每次 alarm 处理审批过期、到期 timer、到期例程、03:00 Dreaming、卡住事件重置，然后安排下一次 alarm。
- 例程触发会创建新的任务会话，并以 `routine_run` 运行；无事可做时允许 `stay_silent`。

### 2.3 Worker / Run

- `drainSession(sessionId)`：取事件 → 标记 processing → 组装上下文 → `runAgent` → 写 trace → 重排 alarm。
- `runAgent` 的上下文：当前时间、会话类型、行为准则、`MEMORY.md`、活跃任务、本批事件说明；进入最多 6 步的工具循环。
- 工具结果回写 `session_messages`；`send_message` / 最终文本进入 Outbox；`send_email` 生成审批并结束本次 run；`stay_silent` 静默结束。
- 会话过长时当前依赖模型上下文与最近消息窗口；文章提到的 compaction 尚未实现（见第 3 节）。
- Workflows 可选：`TaskWorkflow` / `DreamingWorkflow` 只负责调度，循环仍在 DO 的 runner 中，避免两套状态机。

### 2.4 Memory

- 存储：`memory_files`（路径、Markdown、版本、更新者）+ `memory_revisions`（每次写入的前后内容与来源 run）。
- 启动上下文：`MEMORY.md` 作为索引；`instructions/instructions.md` 是用户行为准则；其他文件按需读取。
- 写入：Agent 在 run 内更新记忆；用户可以直接编辑；两者都产生 revision。
- 夜间 Dreaming：Gather（读上次水位后的回廊、任务结论、现有路径）→ Reflect（严格 JSON，最多 6 个写/删操作，可选晨间简报）→ Commit（路径校验、跳过 `instructions/`、写入 + revision + 广播）。
- 与文章的差距：文章建议的「notes / progress 多文件 + 索引按需加载」目前靠提示词约定，还没有强制的 progress 文件生成器；compaction 未实现。

### 2.5 Permissions

- 每次工具调用先经过策略：只读/低风险工具直接执行；对外副作用（邮件等 Tier 2）调用 `createApproval`。
- 生成审批后投递 `defer_approval_form` 卡片，run 结束并保存会话；用户可编辑字段后批准/拒绝。
- 用户的决定以 `approval.resolved` 事件回到 Inbox，启动新 run 恢复原会话并执行/放弃工具。
- 审批有 48 小时过期；alarm 定期清理过期项；Inspector 的 Permissions 面板展示待审批列表。
- 与文章的差距：**凭据代理**（credential store / proxy）与 **auto mode 分类器**尚未实现；目前是「工具白名单 + 显式审批」的简化版本。

### 2.6 Outbox

- Agent 的输出先写入 `outbox`，不直接依赖在线连接；主对话频道与 `task:<id>` 频道分开。
- Dispatcher 在 DO 内：有 WSS 连接时广播 `outbox.message` 并标记 sent；无连接时保持 pending，由 `GET /api/chat/history` / 任务详情接口补齐。
- 一次 run 可以：发消息、什么都不发（静默）、或挂起审批。
- 消息节奏：当前由提示词中的「安静模式」与静默工具控制，尚无基于 eval 的发送频率调优（见第 3 节）。

---

## 3. 与文章的差距与下一步

| 文章建议                          | 当前状态                         | 下一步                                           |
| --------------------------------- | -------------------------------- | ------------------------------------------------ |
| 凭据代理（agent 不直接持有密钥）  | 未实现；密钥在 Worker 环境变量中 | 引入 egress proxy / 短时令牌；工具只拿到代理地址 |
| Auto mode（分类器审查高风险动作） | 未实现；固定工具策略 + 人工审批  | 为工具调用增加风险分级与可配置策略               |
| Compaction / 新会话               | 未实现                           | 会话过长时压缩旧消息，重要内容先落 Memory        |
| 消息节奏 eval                     | 未实现                           | 建立「该不该发」的评估集，默认更安静             |
| 更多事件源（webhook、连接器）     | 仅站内事件与定时器               | 增加 webhook 入口、连接器事件适配                |
| 多 Worker 并行                    | 每会话串行，跨会话并行           | 需要时按用户/会话分片 Inbox                      |
| 记忆 notes/progress 结构化        | 靠提示词约定                     | 为长任务生成 progress 文件，run 开始只加载索引   |

---

## 4. 在界面上如何体现

「透明视界」把六个原语做成可观察的页面，避免它们只存在于设计文档：

- 顶部：Inbox / Timers / Worker / Memory / Outbox / Permissions 的实时计数。
- 收件箱：事件类型、状态、重试次数、payload。
- 定时器：follow-up / schedule、到期时间、状态。
- 权限审批：待审批工具、来源会话、过期时间。
- 最近投递：Outbox 摘要与目标频道。
- 运行轨迹：触发源、批大小、耗时、token、结果。
- 夜间整理：每次 Dreaming 的文件 diff。

这让「常驻」不是一个营销词，而是用户可以随时核对的事实。

---

## 5. 相关文档

- [当前架构与实现](ARCHITECTURE.md)
- [产品需求（MVP）](PRD-MVP.md)
- [高层设计（MVP）](HLD-MVP.md)
- [设计体系](../DESIGN.md)
- [Anthropic：Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)
