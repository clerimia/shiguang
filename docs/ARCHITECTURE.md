# 当前架构与实现说明

本文描述 **仓库里实际运行的实现**，不是理想终态。产品需求见 [PRD-MVP.md](PRD-MVP.md)，高层设计见 [HLD-MVP.md](HLD-MVP.md)；两者的差异集中在文末的「与 HLD 的偏差」。

代码本身应当自解释：名字说清楚它是什么，函数只做一件事。本文只解释**代码里放不下的那些选择**——为什么有这条边界、这条边界挡住了什么。

---

## 1. 目标与非目标

**目标**

- 自托管单家庭（1 部署 = 1 家庭，2–10 人）：每名成员拥有独立的 `UserHub` Durable Object（SQLite）与 R2 媒体前缀；单成员时前端呈现纯单人体验。
- 常驻、零打扰：捕获不需要模型参与，模型输出不阻塞用户操作。
- 一条连续的主对话；长活进入独立的任务会话。
- 记忆可读、可改、可追溯；夜间整理不打扰。
- 所有外部副作用都需要用户明确批准。
- 在本地无任何 API Key 的情况下也能跑通完整流程。

**非目标（MVP）**

- 开放公众注册、多租户 SaaS 计费与高并发隔离。
- 家庭共享公屏 / 共享记忆空间（形态 A 下成员数据互相隔离）。
- 逐 token 流式渲染。
- 完整的离线 PWA 能力。
- 多端已读游标同步。

---

## 2. 运行时拓扑

```
Browser
  ├─ REST /api/* ─┐
  └─ WSS /ws ─────┴─► Worker (Hono) ─┬─► HouseholdRegistry DO (household)
                                     └─► UserHub DO (targetHubId, WebSocket hibernation)
                                          │
                                          ├─ SQLite (corridor, sessions, inbox, outbox,
                                          │          timers, memory, approvals, traces)
                                          ├─ Agent runner ──► LLM adapter
                                          ├─ Alarms ──► timers / routines / Dreaming
                                          └─ Workflow bindings (optional)

R2: media/<memberId>/<uuid>.<ext>
```

- `apps/api/src/index.ts`：`/api/*` 与 `/ws` 交给 Hono；其余请求交给 `ASSETS`，SPA 路由回退到 `index.html`。
- `apps/api/src/durable/household-registry.ts`：单例 HouseholdRegistry Durable Object，管理成员、邀请、状态、每日配额与会话版本；`invite` 不预先创建成员 `UserHub` DO，仅在成员首次登录 `activate` 时初始化，且 `ui_density === 'simple'` 成员若助手名为空则自动写入默认名（`HOUSEHOLD_NAME ?? '拾光'`）以跳过首次命名弹窗。
- `apps/api/src/http/routes/auth.ts`：`GET /api/bootstrap` 根据成员列表计算 `deployment_mode`（`solo | household`），非管理员响应附带管理员显示名 `care_admin_name` 供设置页透明展示。
- `apps/api/src/durable/user-hub.ts`：每位成员一个业务 Durable Object，通过成员 ID 获取并隔离 SQLite 数据；`/ws?as_member=<id>` 协管连接标记为只读观察者，不触发 Outbox `sent` 投递回执，成员关闭 `care_visible` 或被吊销时服务端以 `4003` 关闭连接。
- DO 使用 SQLite 存储；`ctx.blockConcurrencyWhile` 在构造时执行迁移、种子、FTS 探测、卡住事件重置与下一次 alarm 安排。

### 2.1 六个原语

运行模型对应 Anthropic《Building always-on agents》的循环：事件进入 Inbox，Worker 取走并开启一次 run，run 读取 Memory、在 Permissions 内行动，结果写入 Outbox，Timers 负责下一次唤醒。

| 原语         | 本仓库实现                                                                    |
| ------------ | ----------------------------------------------------------------------------- |
| Event Inbox  | `event_inbox` + HTTP handler 落库 + `kick` 唤醒；`drainSession` 批量取事件    |
| Timers       | `timers`（follow-up）+ `routines`（cron 多时段）+ DO alarm 作为 scheduler     |
| Worker / Run | `drainSession` 串行、`runAgent` 工具循环、`run_traces` 审计                   |
| Memory       | `memory_files` + `memory_revisions`；`MEMORY.md` 索引、`instructions/` 准则   |
| Permissions  | `approvals` 表 + `approval_request` part；Tier 2 工具挂起，用户决定回到 Inbox |
| Outbox       | `outbox` 表 + WSS 广播 / 历史补齐；一条记录 = 一条用户可见消息                |

「透明视界」页面直接展示这六个原语的实时状态（含待审批列表），因此架构不是隐含约定，而是界面的一部分。

---

## 3. 两个存储域：模型上下文与用户视图

这是全仓最重要的一条边界。

- **模型上下文**：`session_messages`。保留完整的用户消息、助手消息、工具调用与工具结果、步骤记录。它是 agent 的记忆，保留得越全，agent 越能接着往下做。
- **用户视图**：`outbox`。只包含面向用户的内容，形态接近即时通讯软件的消息流。

两者**不合并**。用户看到的消息是模型产出的一个视图，不是模型内部状态的镜像；反过来，模型的中间过程也不该出现在用户面前。

用户在网页上 `POST /api/send` 往 **Inbox** 投一个事件；agent 产出内容时往 **Outbox** 投递。两者是不同方向的契约，不能互相替代。

---

## 4. 消息模型：part 协议

### 4.1 一次运行 = 一条消息 = 若干 part

```
OutboxMessage {
  id, target_channel, parts: MessagePart[], lineage, notified, dispatch_status, created_at
}
```

part 类型（判别联合，`packages/shared/src/contracts.ts`）：

| type               | 载荷                                      | 何时产生                 |
| ------------------ | ----------------------------------------- | ------------------------ |
| `text`             | `text`、`source_thread_ids?`              | `send_message`、终态回复 |
| `task_status`      | `task_id`、`title`、`status`、`summary`   | `create_task`            |
| `approval_request` | `approval_id`、`tool_name`、可编辑字段    | `send_email`（挂起审批） |
| `briefing`         | `date`、`highlights`、`pending_reminders` | 夜间整理                 |
| `memory_update`    | `paths`                                   | `memory_write`           |
| `question`         | `text`、`options?`                        | `report_result` 带问题   |

一次运行只产生**一条**用户可见消息。任务卡、审批卡、记忆更新与文字回复出现在同一条消息里，用户读到的是一段连贯的回应，而不是散落的气泡。

未知 part 类型在契约层降级为纯文本（`messagePartSchema` 的 preprocess），不会让整条消息渲染失败。

### 4.2 消息血缘

每条消息都带 `MessageLineage`：

| 字段                | 含义                                                                             |
| ------------------- | -------------------------------------------------------------------------------- |
| `turn_id`           | 回合标识。**派生关系靠它串联**                                                   |
| `trigger_type`      | 触发类型：用户消息 / 回廊移交 / 后台任务 / 周期例程 / 跟进闹钟 / 夜间整理 / 系统 |
| `trigger_source`    | 同类触发的具体出处（例如是哪一条例程）                                           |
| `origin_message_id` | 这次回应的源头是哪条用户消息                                                     |
| `is_final`          | 是否本次运行的终态产出                                                           |

**回合的继承规则**：主对话里每条用户消息开启一个新回合；派生出来的东西继承这个回合。于是「用户提问 → 助手回复」和「助手派生的任务 → 任务跑完回注」共享同一个 `turn_id`，前端据此把任务结果放回那次提问附近，而不是漂到时间线末尾。

血缘由运行时补齐，**不进工具参数**，模型无法伪造。

### 4.3 投递规则

> **一次运行的终态产出里有「面向用户的话」，它就回注主对话；没有，就安静入库。**

「面向用户的话」由模型在拥有完整上下文时判断——它就是「要不要打扰用户」的答案。系统不配置「该在什么时候说什么」这类规则。

频道由会话类型决定：

| 会话类型        | 频道         | 是否进主对话时间线           |
| --------------- | ------------ | ---------------------------- |
| 主对话          | `chat`       | 总是                         |
| 任务 / 例程运行 | `task:<id>`  | 只有产出带「面向用户的话」时 |
| 例程创建会话    | `setup:<id>` | 从不（创建过程不污染主对话） |
| 夜间整理简报    | `chat`       | 总是                         |

「安静入库」的任务结果仍会写入任务详情的结论里，用户在《事情》列表里翻得到，只是不弹到眼前。

---

## 5. 统一的任务实体

后台任务、例程运行、跟进闹钟唤醒，全部是同一类实体：一条 `sessions.kind = 'task'` 的记录，靠 `source` 区分来路。

```
Task {
  id, title, status, source, routine_id,
  conclusion: RunConclusion | null,
  turn_id, origin_message_id,
  has_unseen_result, created_at, updated_at
}
```

- `source`：`user_request`（你交代的）/ `agent_delegation`（助手拆解的）/ `routine_schedule`（周期跑的）/ `follow_up_timer`（闹钟唤醒的）。列表接口一次返回全部，可按 `source` 过滤。
- `conclusion`：本次运行的结论。`kind` 区分 `success` / `partial` / `degraded` / `failed`，`summary` 必填（进任务详情与审计），`user_facing_message` 可选（就是「要不要打扰」的答案）。
- `has_unseen_result`：事情完成时若用户还没看过详情，结果标记为未读，直到用户打开详情才清除。判定用 `completed_at > seen_at`，所以「完成时正看着详情页」和「完成后一直没回来」都能正确表达。

**投递结果与产出质量是两个维度**：`run_traces.outcome` 记的是「发了 / 静默 / 挂起 / 失败」，`run_traces.production_kind` 记的是「成功 / 部分完成 / 降级完成 / 失败」。前者回答「有没有打扰用户」，后者回答「做得好不好」。

---

## 6. 执行剖面

> **执行剖面 = 模型 + 工具集 + 上下文基线 + 成本档。**

四个维度独立可配，不能用一个会话类型对一套固定配置：

- **模型档**（`fast` / `balanced` / `deep`）：决定用哪个模型。映射见 `apps/api/src/agent/profile.ts` 的 `modelNameFor`，可用 `LLM_MODEL_FAST` / `LLM_MODEL_BALANCED` / `LLM_MODEL_DEEP` 覆盖。
- **工具集**（`conversation` / `task` / `routine` / `dreaming` / `routine_setup`）：决定这一类运行能调哪些工具。
- **上下文基线**（`accumulated` / `self_contained`）：对话用累积上下文；任务、例程、夜间整理用全新自包含——它们只带本轮输入，不背历史。
- **成本档**（`economy` / `standard` / `premium`）：决定单轮步数与输出 token 上限（`COST_BUDGETS`）。

按会话类型的默认剖面在 `profile.ts` 的 `DEFAULTS`；例程运行是「任务的一种来源」，用更省的一套（`fast` + `economy`）；例程创建会话则是「对话模型 + 累积上下文 + 带建例程工具」——这正是四个维度必须独立的证明。

**用户能配的只有能力与预算**：模型档、成本档，以及一个全局安静开关。**不开放行为规则的自定义**——不给用户写「该记住什么」「该不该说话」的入口。依据：对前沿模型，给出「什么时候该做什么」的硬规则反而降低表现；应当告诉模型目的，由模型判断。

剖面定义在运行时契约层，不依赖具体的 agent loop 实现，将来换运行时不必重做工具契约。

---

## 7. 记忆写入的并发安全

助手改写长期记忆时，如果用户刚在网页上编辑过同一个文件，助手的写入必须被拒绝，而不是静默覆盖。

- **写入接受版本基线**：写入时携带「我依据的是哪一版」；当前版本已变则返回冲突。
- **基线来源**：本次运行读到的版本。本次运行没读过、且该文件最近一次修改来自用户 → 拒绝写入，要求先 `memory_read`；没读过但最近修改来自 agent 或夜间整理 → 允许（覆盖的是自己的内容）。显式传入 `expected_version` 时以传入值为准。
- **冲突返回结构化结果**，包含当前内容，让 agent 重新读取并合并后再写。
- **夜间整理在提交阶段按采集阶段的版本快照校验**：版本已变的文件跳过不硬写，列入 `conflicts` 留给下一轮，并显式报告跳过原因。
- 删除操作同样受版本守卫保护。

### 7.1 来源标注与被引用

- **来源写在正文里**：每次写入都会在正文末尾留下一行行内注记（`<!-- shiguang source: actor · run at=... -->`），记录是谁、哪一次运行、什么时候写的。放在正文而不是另开一张表，保证标注与内容不会失同步——它跟着内容一起被读、被改、被版本化。
- **被引用情况单独记账**：`memory_references` 记录哪些运行把这条记忆读进了上下文（每条记忆只记一次，run 与文件的组合唯一）。记忆页展示来源与引用次数。

---

## 8. 例程：说人话就行

- **新建建例程工具**：`create_routine` 接受自然语言指令与可选的结构化时刻，由模型负责把自然语言翻译成频率；服务端只校验表达式合法性与排下次运行时间。
- **两段式落地**：先不带 `confirm` 调用拿到预览（频率与接下来几次触发时间），助手复述给用户确认；确认后带 `confirm=true` 再调用一次真正创建。频率校验失败时把错误回给模型，让它重新解析。
- **多时段**：一条例程可配置多个触发时刻（`times` / `crons` 数组），展示为「每天 08:13、21:13」。一次性例程到期后标记为「已结束」，不与「已暂停」混列。
- **独立会话**：例程创建发生在 `routine_setup` 会话里，不污染主对话。
- **兜底入口**：表单创建定时任务仍然保留，助手帮不上忙时用户能自己建。

---

## 9. 数据模型

| 表                  | 用途                                                                   |
| ------------------- | ---------------------------------------------------------------------- |
| `settings`          | 键值设置：Dreaming 水位、下次整理时间、模型档与成本档                  |
| `companion`         | 单一助手档案：名字、安静模式、简报时间                                 |
| `corridor_atoms`    | 回廊根记录与线索回复；软删除；`handed_off_at` 标记已移交               |
| `corridor_fts`      | FTS5 trigram 虚拟表；平台不支持时退化为普通表 + `LIKE`                 |
| `sessions`          | 主对话 / 任务 / 例程创建会话 / 夜间整理；带血缘、来源、结论与已读时间  |
| `session_messages`  | 模型、用户、工具消息（JSON 内容）                                      |
| `event_inbox`       | 待处理事件；幂等键、状态、重试次数、payload                            |
| `outbox`            | 用户可见消息：part 数组、血缘、是否进主对话时间线、投递状态            |
| `routines`          | 周期例程：多时段 cron、时区、状态（active/paused/ended）、下次运行时间 |
| `timers`            | 跟进与日程；alarm 消费                                                 |
| `memory_files`      | Markdown 记忆、版本号、更新者                                          |
| `memory_revisions`  | 每次记忆写入的前后内容与来源 run                                       |
| `memory_references` | 哪些运行把这条记忆读进了上下文                                         |
| `run_traces`        | Agent 运行审计：触发源、批大小、耗时、token、投递结果、产出质量        |
| `approvals`         | Tier 2 审批：工具、参数、状态、tool_call_id、过期时间                  |
| `schema_migrations` | 迁移版本记录（DO SQLite 对 `PRAGMA user_version` 返回 `SQLITE_AUTH`）  |

SQLite 内时间统一为 epoch ms；API 边界转为 ISO 字符串。ID 为带前缀的 UUID。

迁移按版本追加，不改写已发布版本：

| 版本 | 内容                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------- |
| v1   | 初始表结构：回廊、记忆、会话、Inbox、Outbox（`render_type` + `payload`）、例程、审批、运行审计          |
| v2   | 会话改血缘/来源/结论/已读时间；Outbox 改 part 数组 + 血缘 + `notified`；例程改多时段 + 状态；新建引用表 |
| v3   | 修正种子化的助手行为准则（`stay_silent` → `report_result`，`defer` → `send_email`），只改仍含旧行的文件 |

---

## 10. 关键流程

### 10.1 回廊捕获（同步、零 Agent）

`POST /api/corridor/atoms` → 校验 → `createCorridorAtom` → 写 `corridor_atoms` + FTS → 返回 `201`。

不进入 Event Inbox，不调用模型。编辑、软删除、回复同理。图片先经 `POST /api/media/upload` 写入 R2，再以 `image_r2_key` 引用。

### 10.2 主对话发送（异步 202）

`POST /api/chat/send`：

1. 生成幂等键与回合标识，写入 `event_inbox`（`chat.message` 或 `handoff`），payload 里带上回合标识。
2. 写入一条用户消息，并把会话的当前回合指向它（用户未补充文字时，显示「想和你聊聊这 N 条回廊记录。」）。
3. 标记相关回廊记录已移交。
4. `kick("main")` 触发后台 drain。
5. 立即返回 `202 { accepted, event_id, session_id }`。

前端乐观追加用户气泡；模型回复通过 Outbox + WSS 到达，断线时由 `GET /api/chat/history` 补齐。

### 10.3 Agent 运行

`drainSession(sessionId)`：

1. 从 Inbox 取该会话的待处理事件并标记 `processing`。
2. 若是 Dreaming，走 Gather → Reflect → Commit。
3. 解析执行剖面，据此选模型、工具集、上下文基线与成本档。
4. `runAgent`：组装系统提示（当前时间、会话类型、行为准则、`MEMORY.md`、活跃任务、事件说明、交付契约），进入工具循环。
5. 工具结果回写会话消息；工具产生的 part 累积在本次产出里。
6. 终态由 `report_result` 给出：产出种类、结论摘要、可选的「面向用户的话」。
7. 按投递规则组装成一条消息写入 Outbox；任务会话另存结论、更新任务卡状态。
8. 写入 `run_traces`，重排 alarm。

同一会话通过 Promise 链串行；不同会话可并行。事件在成功后才标记 `done`，失败记录次数并留待重试/重置。

### 10.4 工具清单

`apps/api/src/agent/tools.ts`：

`corridor_search`、`memory_list`、`memory_read`、`memory_write`、`set_follow_up`、`create_task`、`create_routine`、`list_tasks`、`web_search`、`web_fetch`、`send_message`、`send_email`、`report_result`。

其中 `report_result` 是唯一的终态工具：`summary` 必填（否则工具报错让模型重填），`user_facing_message` 可选。`list_tasks` 让助手能回答「刚才那个任务怎么样了」——它读的是任务的 `conclusion`。

### 10.5 定时任务、跟进与 alarm

- 例程以 cron 表达式集合保存，`next_run_at` 取最早的一次；支持多个时刻。
- alarm 到达时处理：审批过期、到期跟进、到期例程、到点的夜间整理、卡住事件重置，然后安排下一次 alarm。
- 例程触发会创建新的任务会话（`source = routine_schedule`）；一次性例程触发后标记为「已结束」。

### 10.6 Dreaming

- 每天在 `companion.briefing_time`（默认 07:30）创建 `dreaming` 会话，或手动触发。
- Gather：读取上次水位之后的回廊、任务结论与现有记忆路径（带版本号快照）。
- Reflect：模型返回严格 JSON（最多 6 个写入/删除操作，可选晨间简报）；Mock 返回空操作。
- Commit：路径经过安全校验，跳过 `instructions/`，按快照校验版本后写入 `memory_files` + `memory_revisions`，版本已变的文件跳过并列入冲突，更新水位，记录 trace，广播 `dreaming.completed`。
- 若有简报，作为一条 `briefing` part 的消息投递到主对话。

### 10.7 审批

`send_email` 调用 `createApproval` 并产出 `approval_request` part。用户可编辑字段后批准或拒绝；批准写入 `approval.resolved` 事件，恢复原会话运行并执行工具。超过 48 小时自动过期。

---

## 11. 实时协议

WSS `/ws` 由 DO 持有，使用 hibernation API。帧契约在 `packages/shared/src/contracts.ts`：

- `outbox.message`：新消息；`notified` 为真时直接追加到主对话查询缓存，任务与例程创建频道触发失效。
- `task.status_update`：任务状态与最近步骤。
- `dreaming.completed`：记忆与视界失效重取。
- `chat.stream_delta`：已定义，MVP 暂未逐 token 发送。
- `ping`：保活。

前端 `RealtimeProvider` 指数退避重连；重连成功后失效全部查询，避免断线期间的数据空洞。

---

## 11.5 当前 HTTP 接口

HLD 里的接口表是设计稿；下面是代码里真实存在的路由。

| Method & Path                                                               | 作用                                                           |
| --------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `GET /api/auth/config`                                                      | 公开认证配置：`auth_mode`（`passcode \| email_otp`）与家庭名称 |
| `POST /api/auth/login`                                                      | 口令换会话 Cookie                                              |
| `POST /api/auth/email/start` / `POST /api/auth/email/verify`                | 发送与校验 Auth0 6 位邮箱验证码并签发会话 Cookie               |
| `POST /api/auth/logout`                                                     | 注销并递增当前成员会话版本                                     |
| `GET /api/bootstrap`                                                        | 首屏拉取成员信息、部署形态、协管管理员名（非 admin）、助手档案 |
| `GET /api/household/members` / `POST /api/household/invite`                 | 管理员查看成员列表与生成邀请（`?email=` 链接）                 |
| `PATCH /api/household/members/:id` / `POST .../revoke`                      | 管理员编辑成员配置/启停或强制吊销全端会话                      |
| `PATCH /api/me/preferences`                                                 | 成员自主开关 `care_visible` 与调整 `font_scale`                |
| `GET /api/companion` / `PUT`                                                | 助手档案：名字、头像、关注领域、安静模式、简报时间             |
| `GET /api/profile` / `PUT`                                                  | 执行剖面：模型档与成本档（`PUT` 仅管理员本人或协管代调）       |
| `GET /api/chat/history`                                                     | 主对话消息（Outbox part 数组 + 用户消息合并）与任务列表        |
| `POST /api/chat/send`                                                       | 发送用户消息，返回 `202`，异步进 Inbox                         |
| `POST /api/approvals/:id/resolve`                                           | 审批决定，可带用户微调后的参数                                 |
| `GET/POST/PATCH/DELETE /api/corridor/atoms`                                 | 回廊根记录与线索回复的增删改查                                 |
| `GET /api/tasks` / `POST /api/tasks`                                        | 统一事情时间线（支持 `status` / `source` 过滤）与手动创建      |
| `GET /api/tasks/:id` / `POST .../reply` / `POST .../cancel`                 | 任务详情、线程追问与中止                                       |
| `GET /api/routines` / `GET/PATCH/DELETE /api/routines/:id` / `POST .../run` | 例程列表、详情、编辑启停删除与创建                             |
| `POST /api/routine-setup` / `GET /api/routine-setup/:id` / `POST .../reply` | 独立例程创建对话                                               |
| `GET /api/briefings` / `PUT .../preference` / `POST .../generate`           | 每日简报列表、偏好设置与手动生成                               |
| `GET /api/diaries` / `POST .../generate` / `GET/PUT /api/diaries/:date`     | 助手陪伴日记列表、生成、阅读与编辑                             |
| `GET /api/memories` / `GET/PUT/DELETE /api/memories/file`                   | 记忆树与单篇读写删（乐观锁）                                   |
| `GET /api/inspector/overview` / `POST .../dreaming/trigger`                 | 六原语运行总览与手动触发夜间整理（仅管理员）                   |
| `POST /api/inspector/model/probe` / `POST /api/model/probe`                 | 模型健康探测（管理员视界 / 成员自恢复）                        |
| `POST /api/media/upload` / `GET /api/media/:key`                            | 媒体上传与读取（协管 `<img>` 附 `?as_member=`）                |

---

## 12. 认证与安全

- 支持 `passcode`、`mock` 与 Auth0 Passwordless Email OTP 三种认证模式。自有 HMAC 会话 Cookie（`shiguang_session`）有效期 90 天，HttpOnly、SameSite=Lax，同时也接受 Bearer。
- HouseholdRegistry 负责邀请白名单、成员状态与 `session_version`。禁用或吊销成员会使其既有会话立即失效。
- 除公开认证配置和登录接口外，所有 `/api/*` 与 `/ws` 都要通过认证中间件。
- 协管边界：管理员通过 `X-Care-Member`（或媒体/WebSocket 的 `?as_member=`）访问开启了 `care_visible` 的活跃成员 Hub；服务端仅对 `/api/routines*`、`/api/routine-setup*`、`/api/briefings*`、`/api/companion`、`/api/profile` 放行写操作，其余 Hub 写请求统一以 `403 CARE_READ_ONLY` 拦截；`inspector`、`household` 与管理员级 `PUT /api/profile` 对非管理员返回 `403`。
- 前端隔离：`apps/web/src/lib/api.ts` 仅对成员 Hub 路径附带 `X-Care-Member`（绝不带到 `/api/auth/*`、`/api/household/*`、`/api/me/*`）；全站 TanStack Query key 纳入 `viewMemberId`，切换账号或登录/登出时执行 `queryClient.clear()`，协管失效（403 / WS 4003）时自动退回个人视角。
- 统一安全响应头；媒体读取也走鉴权，并按成员前缀隔离。
- `safeMemoryPath` 阻止越界路径；核心记忆文件不可删除。
- 邮件、搜索、网页读取均有超时；网页读取限制 2MB。

---

## 13. 与 HLD 的偏差

| HLD                                                      | 当前实现                                                                          | 原因                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 重任务全部由 Workflows 编排                              | Workflows **可选**；无绑定时在 DO 内联运行                                        | 让 Free 计划与本地环境可运行，同时保留 Paid 路径     |
| Dreaming 分为 Load / Reflect / Commit                    | Load 合并进 Gather                                                                | MVP 数据量小，减少一次序列化与 RPC                   |
| 任务 Agent 循环在 Workflow 中                            | 循环在 DO 的 `runAgent`，Workflow 只负责调度与会话                                | 复用同一 runner，避免两套状态机                      |
| 消息用 `render_type` + `payload`                         | 改为 part 数组 + 血缘                                                             | 一次产出可以带多块内容，且可回溯来路                 |
| 会话分 `main_chat` / `task` / `routine_run` / `dreaming` | 收敛为 `main_chat` / `task` / `routine_setup` / `dreaming`                        | 后台任务与例程运行是同一类实体；例程创建是独立会话   |
| 交付规则由渲染类型隐含                                   | 结构化产出 + 单一投递规则                                                         | 「要不要打扰」由模型判断，不配规则层                 |
| 仅 `GET /api/chat/history` 返回 Outbox                   | 额外返回 `user_messages`                                                          | 主对话没有会话消息接口，用户消息需与消息合并渲染     |
| 任务由 Agent 创建                                        | 额外提供 `POST /api/tasks`                                                        | 任务页需要手动创建入口                               |
| 审批仅存在于 Outbox payload                              | 增加 `approvals` 表与 `tool_call_id`                                              | 需要状态机、幂等恢复与过期处理                       |
| Tier 2 挂起由模型调用 `defer` 工具发起                   | 网关拦截 `send_email` 并产出 `approval_request` part                              | 不让模型自己「暂停自己」，拦截必须发生在网关层       |
| 任务列表只有 `status` 过滤                               | 统一「事情」时间线，另支持 `source` 过滤，任务带结论与未读标记                    | 后台任务、例程运行、闹钟醒来要在一个地方看全         |
| 未定义 FTS 降级                                          | trigram FTS5，失败回退 `LIKE`                                                     | 兼容 DO SQLite 能力差异与中文短查询                  |
| 例程用 `cron_expr` + `enabled` 布尔量                    | 实体存 `crons[]` / `times[]` + `status` + `once`；HTTP 写入仍收单个 `cron_expr`   | 一条例程可配多时段；「一次性到期」与「暂停」语义不同 |
| 例程由 `POST /api/routines` 直接创建                     | 主路径是 Agent 的 `create_routine` 两段式（预览 → 确认），HTTP 表单创建降级为兜底 | 自然语言说需求更准，表单留给助手帮不上忙时           |
| 任务与例程是两套接口                                     | 统一为「事情」：`sessions.kind='task'`，用 `source` 区分来源                      | 后台任务、例程运行、闹钟醒来本质是同一件事           |
| 没有执行剖面                                             | 新增 `GET/PUT /api/profile`：模型档与成本档                                       | 四维独立，行为规则不开放给用户                       |

---

## 14. 失败模式与边界

- **模型不可用**：回退 Mock 或记录失败 trace；用户消息不会丢失，可在 Inbox 重试。
- **WSS 断线**：不影响写入；重连后全量失效查询。Outbox 在有连接时标记 sent，无连接时保持 pending 供历史接口读取。
- **DO 重启**：`blockConcurrencyWhile` 重置 processing 状态；alarm 重新安排。
- **内存/长任务**：内联模式受 DO 生命周期限制；生产长任务建议启用 Workflows。
- **搜索**：中文 1–2 字查询不走 FTS，自动使用 `LIKE`。
- **并发写记忆**：见 §7，写入冲突时拒绝而不是覆盖。

---

## 15. 测试策略

四个 seam，都只断言外部可观察的行为：

| seam       | 位置                                    | 覆盖                                                         |
| ---------- | --------------------------------------- | ------------------------------------------------------------ |
| 共享契约   | `packages/shared/src/contracts.test.ts` | Zod 边界：part 类型、血缘、结论、任务、剖面                  |
| HTTP 边界  | `apps/api/test/api.test.ts`             | Miniflare：真实 Worker + 真实 DO + 真实 SQLite，不 mock 仓储 |
| Agent 单元 | `apps/api/test/agent.test.ts`           | 假的运行时端口，驱动运行循环的对外契约                       |
| 前端纯函数 | `apps/web/src/test/`                    | 展示与日期逻辑                                               |

Mock LLM 可以被一条 `[mock]{...}` 指令确定性地驱动（指定要依次调用的工具、可选的终态产出），因此 part 协议可以端到端验证，且无网络、无账号即可运行。
