# RFC-0004：多 Channel 根会话、异步任务编排与统一调度引擎

| 字段           | 值                                                                                                                      |
| :------------- | :---------------------------------------------------------------------------------------------------------------------- |
| **RFC 编号**   | `RFC-0004`                                                                                                              |
| **状态**       | Accepted                                                                                                                |
| **覆盖范围**   | `apps/api/src/durable`、`apps/api/src/agent`、`packages/shared`、`apps/web/src/pages/tasks`                             |
| **所属总架构** | [RFC-0000 总体架构](../ARCHITECTURE.md)                                                                                 |
| **关联 RFC**   | [RFC-0001 存储域与产物](STORAGE.md) · [RFC-0002 工具面与安全门禁](TOOLS.md) · [RFC-0003 Machine 多设备协议](MACHINE.md) |
| **更新日期**   | `2026-12-24`                                                                                                            |

> 本文关键词 **必须（MUST）**、**禁止（MUST NOT）**、**应该（SHOULD）**、**可选（MAY）** 遵循 RFC 2119 语义。

---

## 1. 摘要（Summary）

本 RFC 定义拾光的**多 Channel 独立根会话模型、异步后台任务编排（Orchestrator ↔ Background Task Worker）以及 DO 内逻辑三层解耦的统一调度引擎（Timer → Inbox → Scheduler）**：

1. **一端一根会话，资产全局共享**：每个传输通道（`web`、`feishu` 及未来接入的 IM）拥有各自独立的连续根 Session（Orchestrator）与聊天记录流；`Moment Stream`、`Memory`、`Vault`、`Artifacts`、`Capabilities` 与全部 `Task / Schedule` 归属同一个单人 Bot 全局共享。
2. **主子能力硬剥离**：各 Channel 根 Session 保持为纯轻量编排大脑（不挂载 Home 文件/`exec` 与 Companion 设备/浏览器），通过后台任务 5 件套与定时 5 件套调度并发执行；所有重执行、文件操作、设备与浏览器调用统一下沉至**单一通用后台 Task Worker**（严格 1 层扁平，禁止嵌套派发）。
3. **Routine 即 Task，统一安全边界**：一次性任务、单次预约、周期 Routine 与系统日常节律（早晚简报、陪伴日记、夜间 Dreaming）统一收敛到 `tasks + task_triggers + task_runs` 模型；废除 Routine 特殊只读阉割，安全边界统一由设备/能力信任档位与 `ToolPark` 审批兜底。
4. **DO 内逻辑三层解耦**：在 `UserHub DO` 内以 `task_triggers` + DO `alarm()` 作 **Timer** 幂等投递，以 `task_runs(queued)` + `pi-durable InboxDoc` 作两级 **Inbox**，由 `UserHub` **Scheduler** 统一消费并承担并发、重叠（Overlap）、错过（Misfire）与熔断门控。

---

## 2. 动机与约束（Motivation）

1. **打破阻塞式 ReAct 瓶颈，保持编排者永远在线**：传统单循环 Agent 在执行多页调研、脚本运行或长文生成时会完全阻塞主对话，用户既无法追问也无法并行派活；必须将“与用户保持实时沟通的 Orchestrator”与“独立并发推进重活的 Background Worker”彻底解耦。
2. **根治主对话上下文污染与提示词膨胀**：若主对话挂载 Home VPS 文件原语与 `exec`，模型会倾向于在永久连续的根会话内顺手翻文件、读日志、跑命令，迅速把常驻上下文撑爆并拖慢交互；主子硬剥离既大幅精简主对话常驻工具面，也从物理上强制“轻活当场答，重活拆后台”。
3. **消除多端混流错位**：Web/PWA 的深度协作与飞书个人私聊的碎片沟通语境天然不同，强行混进同一条聊天流容易造成跨端上下文跳变；采用 `1 Channel ↔ 1 Root Session` 既保留每端连续对话的清爽感，又通过共享 `Memory`、`Artifacts` 与 `Task` 池保持“同一个 Bot”的统一心智。
4. **消除 Timer 与 AI 执行耦合的可靠性隐患**：在 DO `alarm()` 中直接同步拉起 LLM 会导致慢任务拖死定时精度、断线或熔断时丢触发、多周期触发风暴以及 `set_follow_up` / `Routine` / 简报 / 日记 / Dreaming 五套零散定时逻辑并存。引入 DO 内 **Timer → Inbox → Scheduler** 逻辑三层解耦，零外部队列即可根治上述问题。
5. **消除人为的 Routine 权限割裂**：单人自部署场景下，周期任务本质是带定时触发器的 `Task`；若将 Routine 一刀切锁死为只读，用户在自己 Home VPS 上跑定时抓取、脚本巡检或产物生成将寸步难行。权限与风控应由资源本身的信任模型统一裁决，而非按触发来源重复造规则。

---

## 3. 目标与非目标（Goals & Non-Goals）

### 目标

- 确立 `1 Channel ↔ 1 Root Session` 映射与跨端路由契约（`origin_channel` + 改道、`target_channel`）。
- 确立主对话（Orchestrator）与后台任务（Worker）的硬性工具剥离、1 层扁平边界与 `effort` 预算映射。
- 实现混合分层回流与 `pi-durable InboxDoc` 驱动的三态投递（忙时 `steer`、闲时合批唤醒、审批挂起时不打断）。
- 提供完整 Fire-and-Steer 控制面（`steer` / `enqueue` / 硬中止 `cancel` + 一次性任务 `done` 后原会话续聊）与非阻塞 `waiting` 卡片透传。
- 用单一 **Timer → Inbox → Scheduler** 引擎统一承接一次性任务、单次预约、周期 Routine 与系统内置节律（早晚简报、陪伴日记、Dreaming）。

### 非目标

- 引入 Cloudflare Queues、独立 Cron Worker、Redis 等外部消息中间件（单实例 DO SQLite 内逻辑解耦已足够强一致）。
- 后台任务递归嵌套派发子任务（Swarm / 多层树状子 Agent）。
- 为不同工种拆出多套人格化 Subagent 实体（继续采用单一通用 Worker + Skills + `effort` 驱动）。
- 保留独立的 `routine_setup` 临时会话类型或独立的 `set_follow_up` 闹钟表。

---

## 4. 详细设计（Specification）

### 4.1 多 Channel 独立根 Session 与全局共享边界

拾光采用 **一 Channel 一根会话（1 Channel ↔ 1 Root Session）** 模型：

| 维度                    | 隔离 / 共享策略     | 规范与不变量                                                                                                                                                       |
| :---------------------- | :------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Chat 根会话与聊天流** | **按 Channel 独立** | 每个 Channel（`web`、`feishu` 及未来扩展的 IM）映射 1 个独立根 `Conversation`（如 `channel_root:<channel_id>`）与独立 Outbox 通道（`chat:<channel_id>`），互不混流 |
| **Bot 资产与状态池**    | **全局共享**        | `Moment Stream`（拾光）、三层 `Memory`（含 Dreaming）、`Vault`、`Artifacts`、`Capabilities`（Home / Companion / MCP / Skills）归属同一 Bot，全端共享               |
| **Task 与 Schedule 库** | **全局共享**        | 全部一次性任务、定时触发器与历史 Run 统一存库，在任一 Channel 的 `task_list` / `schedule_list` 以及 Web `/tasks` 页面均可查看与操控                                |

**跨端路由不变量**：

1. **主动派发的后台 Task**：创建时**必须**记录 `origin_channel`（发起该任务的 Channel 标识）。其 `waiting` 卡片与终态回流默认路由回 `origin_channel` 的根 Session；若用户在另一端（如 Web）对该任务发起 `task_update`（steering）或显式指定“发到这边”，服务端**必须**更新其回流目标（或向当前交互端抄送回执）。
2. **用户自建定时任务（Routine / `once`）**：每条触发器**必须**携带显式 `target_channel`（默认取创建所在端；从 Web UI 创建默认 `web`），并允许用户在设置页或定时规则编辑中修改推送目标 Channel。

---

### 4.2 主子硬剥离与执行者模型

拾光在运行时严格区分两个角色，并做**硬性工具面剥离**（具体工具目录见 [RFC-0002](TOOLS.md)）：

| 维度         | Channel 根 Session（Orchestrator）                                                                                                                                                                                     | Background Task Worker（单一通用执行者）                                                                                                |
| :----------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- |
| **职责定位** | 常驻响应的主编排大脑（Chief of Staff）：理解意图、快速直答、拆派与纠偏任务、汇总结论、轻交付                                                                                                                           | 独立隔离的重执行工作台：多步调研、文件/代码处理、命令执行、浏览器与协管设备操作、重交付                                                 |
| **对话隔离** | 按 Channel 长期连续，永不塞入后台工具日志                                                                                                                                                                              | 一次性 Task 独立子 `Conversation`（可续聊）；周期触发每次开全新子 `Conversation`（防滚雪球）                                            |
| **独有工具** | 后台任务 5 件套：`task_start`、`task_list`、`task_get`、`task_update`、`task_cancel`                                                                                                                                   | Home 在线直出 7 文件原语 + 增强 `exec`；Companion `device_list` / `device_invoke`（含 `browser`）；重型/从设备拉取的 `publish_artifact` |
| **禁用工具** | **禁止**挂载任何 Home 文件/`exec` 与 Companion 设备/浏览器工具                                                                                                                                                         | **禁止**挂载 `task_start` / `task_update` / `task_cancel` 等后台派发操控工具（**严格 1 层扁平，禁止嵌套派发**）                         |
| **共有工具** | `memory`、`moment_search`、`web_search`、`web_fetch`、`list_artifacts`、`read_artifact`、`skill_load`、`tool_search` / `tool_call`、**定时触发 5 件套（`schedule_*`）**、轻量 `publish_artifact`（≤3000 字自包含文本） | 同左（含 `schedule_*`，允许后台任务在执行中按需创建单次预约或落库定时规则）                                                             |

**核心不变量**：

- **单一通用执行者**：不拆出多个独立人格化 Subagent 类型；专业工作流通过 `skill_load`、延迟加载工具与 `task_start.effort` 参数动态适配：
  - `effort = "low"` → 轻量档（低步数/低成本模型）；
  - `effort = "medium"`（默认）→ 标准档；
  - `effort = "high"` → 深度档（强推理模型 + 更高步数预算）。
- **Routine 即 Task，统一安全边界**：定时触发的 Run 与一次性后台 Task 运行在**完全相同的 Task Worker 工具面**上，**不再**对 Routine 做特殊只读阉割。安全门禁统一由设备/能力信任模型兜底：
  - `primary` Home（`autonomous`）：由 OS 账号权限兜底，一次性与定时任务均可自主运行脚本与文件操作；
  - `companion`（`confirm_high_risk`）与受限 MCP（`requireApproval = true`）：高危操作统一经 `beforeTool` 触发 `ToolPark + ApprovalSignal` 挂起等待人工审批（零算力等待，超时 48 小时未批自动拦截）。

---

### 4.3 统一数据模型与 DO 内三层解耦（Timer → Inbox → Scheduler）

在单实例 `UserHub DO`（SQLite + 单个 DO Alarm + `pi-durable`）内实现**物理同库、逻辑三层解耦**，不引入外部消息队列：

```text
  主对话 task_start / Web 手动创建                  定时触发规则（once / cron / 系统节律）
               │                                               │
               │ 直接写入 queued Run                           ▼
               │                            ┌────────────────────────────────────┐
               │                            │ ① Timer（task_triggers + DO alarm）│
               │                            │ • 扫描 next_fire_at <= now         │
               │                            │ • 按 dedupe_key 幂等写入 queued Run │
               │                            │ • 推进 next_fire_at · 重设 Alarm    │
               │                            │ • 绝不在 alarm() 内同步等 LLM       │
               │                            └─────────────────┬──────────────────┘
               ▼                                              ▼
  ┌────────────────────────────────────────────────────────────────────────────────┐
  │ ② Inbox（两级持久化收件箱）                                                      │
  │  • 派发队列：SQLite task_runs(status = 'queued')（待拉起 Run + planned_at）      │
  │  • 会话收件箱：pi-durable 原生 InboxDoc（发往根 Session 的回执 & 子任务 steer）   │
  └───────────────────────────────────────┬────────────────────────────────────────┘
                                          ▼
  ┌────────────────────────────────────────────────────────────────────────────────┐
  │ ③ Scheduler（UserHub 统一拉取消费）                                              │
  │  • 并发门控（默认最多 3 个活跃 Run，超出留队）                                    │
  │  • Overlap 门控（默认 skip：同触发器上轮仍 running/waiting 时跳过本次）            │
  │  • Misfire 策略（熔断/宕机错过多次：宽限窗口内最多合并补跑 1 次，超窗跳过）         │
  │  • ModelGuard 门控（熔断/超日预算时安全留队，恢复后再拉起，不丢不空转）             │
  └───────────────────────────────────────┬────────────────────────────────────────┘
                                          ▼
                        拉起独立子 Conversation（Background Task Worker）
```

#### 三张核心表与职责边界

1. **`tasks`（任务定义 / 聚合实体）**：
   - `id`、`title`、`prompt`、`kind`（`one_off` | `scheduled` | `system`）、`effort`、`origin_channel`、`target_channel`、`status`（收敛为 5 组：`scheduled / queued`、`running`、`waiting`、`done`、`failed / cancelled`）、`latest_run_id`、`latest_conclusion_json`、`is_system`（系统内置节律为 `1`，禁止删除）、`expected_outputs_json`、`source_artifact_refs_json`。
2. **`task_triggers`（统一触发器）**：
   - `id`、`task_id`、`trigger_kind`（`once` | `cron`）、`cron_expr`（可空）、`fire_at`（`once` 目标时刻，可空）、`timezone`、`enabled`、`overlap_policy`（默认 `skip`）、`misfire_grace_ms`（默认 30 分钟；系统节律可按需配置）、`next_fire_at`、`last_fired_at`。
   - 废除独立的 `set_follow_up` 闹钟表与 `routine_setup` 会话类型：一次性提醒/预约即 `trigger_kind = "once"`，周期例行即 `trigger_kind = "cron"`，定时配置直接在主对话内经 `schedule_create`（带 `preview → confirm`）完成。
3. **`task_runs`（每次执行的独立运行记录 & 派发 Inbox）**：
   - `id`、`task_id`、`trigger_id`（可空）、`dedupe_key`（唯一约束，定时触发为 `trigger:<trigger_id>:<planned_ts>`）、`conversation_id`（对应 1 个 `pi-durable` 子 `Conversation`）、`status`（`queued` | `running` | `waiting` | `done` | `failed` | `cancelled` | `skipped`）、`planned_at`、`started_at`、`completed_at`、`target_channel`、`conclusion_json`、`notified`。

#### 系统日常节律统一纳管

- **早间简报**、**晚间简报**、**陪伴日记**、**夜间 Dreaming** 均作为 `is_system = true` 的受保护内置定时任务注册到 `tasks + task_triggers`：
  - 简报可调生成时间与偏好，独立通知，不按 `target_channel` 发往聊天，见 [RFC-0007](FIRST-MEETING.md)，**禁止**通过普通删除接口移除；
  - 全部经由同一套 **Timer → Inbox → Scheduler** 引擎调度、限流、熔断保护与审计追踪，消除 `UserHub.alarm()` 内多套零散硬编码分支。
  - Dreaming 运行时仍遵循 [RFC-0001](STORAGE.md) 与 [RFC-0002](TOOLS.md) 的专用隔离剖面（从主对话/近期轨迹受控读取，禁挂载 Machine / Vault / 外部 MCP，禁改 `SOUL.md`）。

#### Scheduler 消费策略不变量

- **触发时机**：Timer 写入新 `queued` Run 后立即唤醒一次 Scheduler 扫描；任一 Run 进入终态（`done / failed / cancelled`）或 `ModelGuard` 从熔断/冷却期恢复时，再次触发 Scheduler 补位消费。
- **全局并发上限**：默认同时最多 **3** 个活跃后台 `task_runs`（`running` 状态）；超过上限的新 Run 保持 `queued` 留在 Inbox 按 `planned_at / created_at` FIFO 排队，绝不拒绝或丢弃。
- **Overlap（重叠）策略**：同一 `trigger_id` 触发时，若该任务上一轮 Run 仍处于 `running` 或 `waiting`，默认执行 **`skip`**（记一条 `skipped` 审计记录，不叠加堆积、不强杀正在等待审批的旧任务）。
- **Misfire（错过触发）策略**：当因 DO 停机、模型熔断或长时间离线导致单个 `cron` 触发器错过多个计划点时，Timer **必须**折叠历史窗口，在 `misfire_grace_ms` 内最多投递 **1 次**最近周期的补跑（且在输入中注明 `Late: scheduled=... actual=...`），超出宽限窗口的过期点一律跳过，防止恢复瞬间任务雪崩。
- **模型门控**：配置缺失或需人工修复时，按 [RFC-0007](FIRST-MEETING.md) 跳过并审计。暂时不可用、限流或日预算耗尽按恢复时刻退避；同一触发器只保留最近一个未开始的周期，其余标记 `skipped`。恢复领取前再次核对启用状态、宽限期和重叠，过期的计划（含 once）跳过。取消、失败、跳过和已执行的副作用均不重放。普通并发排队不因此丢失用户手动任务。
- **恢复权限与输入**：队列和 Run 保存服务端判定的执行来源及其受限上下文。恢复前还原 [受限导入](FIRST-MEETING.md)、[设备授权](MACHINE-ONBOARDING.md) 以及 [交付版本](ARTIFACTS.md)；缺失必要上下文则拒绝执行，不改用普通工具集、默认设备或最新版本。

---

### 4.4 混合分层回流与三态投递协议（Callback Delivery）

后台 Task 进入终态（`done` / `failed`）或被硬中止（`cancelled`）后，遵循**混合分层回流策略**：

| 任务来源                                               | 默认回流规则                                                                                                                                                                                                   |
| :----------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **主动派发的后台 Task**（用户或主对话触发）            | **必须**向目标 Channel 根 Session 的 `pi-durable InboxDoc` 投递结构化任务回执（含 `task_id`、`run_id`、`status`、`summary`、`published_artifact_refs`），由根 Session 整合上下文后决定如何回复用户或发起下一步 |
| **定时触发任务**（`once` / `cron` Routine / 系统节律） | **默认安静入库**（`outcome = "silent"`，仅落库任务记录并在 `/tasks` 可查）；仅当本次 Run 产出面向用户的新发现、明确提醒或需告知的失败（内置简报除外）时，才向 `target_channel` 根 Session 回流或推送           |

**根 Session 三态投递（复用 `pi-durable InboxDoc`）**：

当任务回执到达目标 Channel 根 Session 时，根据该根 Session 当前状态自动采取三态投递：

1. **Busy（正在推理/调用工具）**：以 `whenBusy: "steer"` 写入 `InboxDoc`，在下一轮模型调用边界前自动注入回执，让编排者当轮顺手消化，不丢进度。
2. **Idle（空闲休眠）**：唤醒根 Session 发起一次整合运行；若同一小窗口内有多个并发任务相继完成，其回执自然合批进入同一轮运行，避免向用户连发零碎消息轰炸。
3. **Paused on Approval（根 Session 自身挂起于审批）**：回执静默留在 `InboxDoc` 排队，**禁止**打断或取消当前审批挂起；待用户完成审批恢复运行后再按序送达。

**编排者上下文常驻感知**：

- 每个 Channel 根 Session 的动态系统提示中，**必须**注入当前进行中（`queued` / `running` / `waiting`）以及近期刚结束且尚未被本会话消化的后台任务精简清单（`task_id`、`title`、`status`、`origin_channel`、`summary`），让编排者无需轮询即可感知全局态势。

---

### 4.5 Fire-and-Steer 操控、一次性续聊与 `waiting` 隔离

#### 中途纠偏（`task_update`）与硬中止（`task_cancel`）

- **`task_update(task_id, message, strategy?)`**：
  - `strategy = "steer"`（默认，软纠偏）：对运行中任务通过 `pi-durable` `whenBusy: "steer"` 在下一个模型/工具边界立刻注入新指令，**保留已有进度与工具成果**；适用于“顺便加上竞品价格”“换个方向查”等纠偏。
  - `strategy = "enqueue"`（排队追加）：通过 `whenBusy: "followUp"` 排队，等当前这轮自然结束后再衔接执行；适用于“做完后顺便补一版摘要”。
  - **已 `done` 一次性任务的原会话续聊（Reopen）**：当目标为一次性 Task 且当前处于 `done`（未取消）时，`task_update`（以及 Web `/tasks` 详情页的直接追问）**必须**向该任务既有子 `Conversation` 注入新输入并重新激活（`status → running`），完整延续原上下文与工作台轨迹，避免同一事项反复新开任务造成碎片化。
  - **周期定时任务不复用旧会话**：周期触发任务的每次计划触发**必须**创建全新子 `Conversation`（新 Run），防止长周期运行上下文无限膨胀；对单次历史 Run 的追问仅作用于该次 Run，不影响后续周期的干净启动。
- **`task_cancel(task_id, reason?)`**：
  - 对 `queued` Run 直接标记 `cancelled` 出队；对 `running` / `waiting` Run 调用 `pi-durable` `conv.abort()` 执行硬中止，并拒绝其名下全部未决审批。
- **诚实回执契约**：`task_update` 返回仅代表「指令已提交入队」，不代表已执行完毕；编排者**禁止**在收到子任务回执前提前向用户宣称“已修改完成”或“已彻底停止”。

#### `waiting` 态非阻塞透传

当后台 Task 在执行过程中进入 `waiting`（受限 MCP / Companion 高危审批、`ask_user` 结构化反问、或 `browser` 人工接管）：

1. 服务端将对应的交互卡片（`approval_request` / `question` / `browser_handoff`）投影推送到该任务的路由目标 Channel（`origin_channel` 或 `target_channel`，如 Web `chat:web` 或飞书私聊），并同步反映在 `/tasks` 任务详情。
2. 用户在卡片上点击确认/编辑/拒绝、回答反问或点击「交还控制权」时，请求**必须直接投递给该子任务的 `ApprovalSignal` 或子 `Conversation`**，原地恢复子任务推进。
3. 整个等待与响应闭环**绝不阻塞、也不唤醒**目标 Channel 的根 Session，用户随时可在同一 Channel 继续与主对话聊其他事情。

---

### 4.6 模型侧工具契约（与 RFC-0002 对齐）

底层统一落库 `tasks + task_triggers + task_runs`，模型侧按权限边界拆为清晰两组（详细安全与延迟策略见 [RFC-0002](TOOLS.md)）：

#### 组 A：后台任务 5 件套（仅 Channel 根 Session 可见）

| 工具名        | 关键参数                                                                                        | 语义与不变量                                                                                                                     |
| :------------ | :---------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------- |
| `task_start`  | `title`, `prompt`, `effort?` (`low\|medium\|high`), `expected_outputs?`, `prior_artifact_refs?` | 创建一次性后台任务并入派发队列，立即返回 `task_id`（非阻塞）；仅传提炼事实与引用，禁拷贝整段聊天历史；**禁标 `replay: "safe"`**  |
| `task_list`   | `query?`, `status?`, `kind?`, `limit?`                                                          | 查询全局任务与最近结论摘要（支持跨 Channel 查找已有任务以便续聊）；`replay: "safe"`                                              |
| `task_get`    | `task_id`, `limit?`, `cursor?`                                                                  | 读取单条任务详情：原始目标、状态、步骤轨迹、关联产出物与最近几轮对话；`replay: "safe"`                                           |
| `task_update` | `task_id`, `message`, `strategy?` (`steer\|enqueue`), `prior_artifact_refs?`                    | 向运行中任务发中途指令，或唤醒 `done` 一次性任务续聊；若从非 `origin_channel` 发起则更新/抄送回流路由；**禁标 `replay: "safe"`** |
| `task_cancel` | `task_id`, `reason?`                                                                            | 硬中止排队中或运行中的任务并清理未决审批；**禁标 `replay: "safe"`**                                                              |

#### 组 B：定时触发 5 件套（主对话与后台 Task 均可用）

| 工具名            | 关键参数                                                                                                                          | 语义与不变量                                                                                                                          |
| :---------------- | :-------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| `schedule_list`   | `enabled?`, `kind?`, `limit?`                                                                                                     | 列出所有定时触发规则（含 `once`、`cron` 与系统节律的下次触发时间）；`replay: "safe"`                                                  |
| `schedule_get`    | `schedule_id`                                                                                                                     | 查看单条定时规则的完整触发配置、目标 Channel 与最近运行记录；`replay: "safe"`                                                         |
| `schedule_create` | `title`, `prompt`, `schedule` (`{ kind: "cron"\|"once", expression?, at?, timezone? }`), `target_channel?`, `effort?`, `confirm?` | 创建单次预约或周期任务；周期任务在对话中未带 `confirm: true` 时先返回频率与未来 3 次触发预览，确认后再落库；**禁标 `replay: "safe"`** |
| `schedule_update` | `schedule_id`, `title?`, `prompt?`, `schedule?`, `enabled?`, `target_channel?`, `effort?`                                         | 修改定时规则、启停（`enabled: false/true`）或切换推送目标 Channel；改时间时整块替换 `schedule`；**禁标 `replay: "safe"`**             |
| `schedule_remove` | `schedule_id`                                                                                                                     | 删除用户自建定时任务（**禁止**删除 `is_system = true` 的系统内置节律）；**禁标 `replay: "safe"`**                                     |

---

## 5. 安全、隐私与可靠性（Security, Privacy & Reliability）

1. **统一风控、不按触发方式开后门或造特例**：不论一次性还是定时触发，对 Companion 高危操作与受限 MCP 一律经 `ToolPark + ApprovalSignal` 挂起等待审批；Home 专属电脑由操作系统账号兜底；`Vault` 绝不进入任务提示词或执行机环境。
2. **幂等与副作用禁重放**：Timer 投递强制携带唯一 `dedupe_key`，保障 DO 重启或 Alarm 重入绝不重复拉起同一周期 Run；`task_start`、`task_update`、`task_cancel`、`schedule_create/update/remove` 全部禁止标记 `replay: "safe"`。
3. **资源与成本兜底**：全局活跃并发上限 + Overlap `skip` + Misfire 折叠 + `ModelGuard` 熔断/日预算门控四重防线，防止定时任务与并行后台任务打爆 DO 内存或模型预算。
4. **单层扁平防失控**：后台 Worker 物理上不挂载 `task_start`，根绝子任务递归套娃导致的无限扇出与失控计费。

---

## 6. 备选方案与取舍（Alternatives Considered）

| 决策点               | 选定方案                                                        | 备选方案                              | 取舍依据                                                                                                                                |
| :------------------- | :-------------------------------------------------------------- | :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| **多端会话映射**     | 1 Channel ↔ 1 独立根 Session，资产与任务全局共享                | Web 与飞书合并单一根 Session          | 不同端沟通语境不同，硬合一条流会导致上下文跳变；资产、记忆与任务池全局共享已足以保持“同一个 Bot”的连续认知                              |
| **主子工具边界**     | 主对话硬剥离 Home 文件/`exec` 与设备工具，全部下沉后台 Task     | 主对话保留 Home 只读探测或完整工具    | 实战 Case 表明主对话只要保留文件读取就会忍不住顺手查文件污染主上下文；硬剥离最彻底，主对话永远轻快可控                                  |
| **Routine 权限模型** | Routine 即 Task，与一次性任务共享同一 Worker 与统一信任审批模型 | Routine 强制全局只读阉割              | 安全边界由设备角色（Home `autonomous` / Companion `confirm_high_risk`）与 MCP 审批统一兜底，单人 VPS 上的定时脚本本来就需要真实执行能力 |
| **调度引擎形态**     | `UserHub DO` 内逻辑三层解耦（Timer → Inbox → Scheduler）        | Cloudflare Queues / 独立 Cron Worker  | 单人单实例架构下，DO SQLite + Alarm 即可实现强一致事务投递与消费，免额外网络跳数与队列运维                                              |
| **Steering 语义**    | `steer`（软纠偏保进度）+ `enqueue` + `task_cancel`（硬中止）    | 仅 `interrupt`（每次重跑）+ `enqueue` | `pi-durable` 原生支持 `whenBusy: "steer"`，能在工具/轮次边界无缝融入新方向而不浪费已跑进度，需要强停时显式走 `task_cancel`              |
| **已完成任务续聊**   | 一次性 `done` 任务支持原会话 reopen；周期任务每次触发新 Run     | 所有 `done` 任务均不可变              | 一次性任务按主题延续可避免重复建任务碎片化（对齐 Today Case 3）；周期任务必须隔离每次 Run 防长期上下文滚雪球                            |

---

## 7. 演进阶段与验收清单（Rollout & Acceptance Criteria）

### 演进阶段

- **P0 · 多 Channel 根会话与数据模型**：`channel_roots` 独立映射各通道，`task_triggers` 管理触发计划，`tasks` 与 `task_runs` 分别保存任务及其每次执行。
- **P1 · DO 内 Timer → Inbox → Scheduler 引擎**：重写 `UserHub.alarm()` 为纯 Timer 幂等投递；实现统一 Scheduler（并发上限 3、Overlap `skip`、Misfire 折叠、ModelGuard 门控）；将早晚简报、陪伴日记、Dreaming 迁入受保护系统内置触发器。
- **P2 · 主子工具面硬剥离与 5+5 工具集**：从根 Session 移出 Home 文件/`exec` 与设备工具，收口为后台任务 5 件套 + 定时触发 5 件套；后台 Worker 移除 Routine 只读阉割并禁用嵌套派发。
- **P3 · 三态回流、续聊与非阻塞 `waiting` 透传**：实现终态回执写入目标 Channel 根 Session `InboxDoc`（忙/闲/审批挂起三态）及未消化任务上下文注入；实现一次性任务 reopen 续聊与 `waiting` 卡片投影至目标 Channel 且交互直连子任务。

### 验收清单

- [ ] **多 Channel 隔离与共享**：`web` 与 `feishu` 各自维护独立根 Session 与聊天记录，不互串消息；两端的 `Memory`、`Artifacts` 与 `Task` 列表全局一致可见。
- [ ] **跨端路由**：在飞书发起的后台任务，其 `waiting` 卡片与终态回流默认回到飞书根 Session；在 Web 对其发起 `task_update` 后能正确改道或抄送 Web；定时任务严格按 `target_channel` 路由。
- [ ] **主子硬剥离与 1 层扁平**：根 Session 工具清单不含 Home 文件/`exec` 与 `device_*`；后台 Worker 工具清单不含 `task_start / task_update / task_cancel`，但可调用 `schedule_*` 与完整设备能力（受信任档位与审批门禁保护）。
- [ ] **三层调度可靠性**：DO `alarm()` 仅做幂等入队不阻塞等待 LLM；同一 `dedupe_key` 重入不重复建 Run；活跃 Run 达上限时新任务排队等待；同触发器 Overlap 默认 `skip`；熔断恢复后 Misfire 折叠为最多 1 次补跑。
- [ ] **三态回流与非阻塞 `waiting`**：主对话忙时 `steer` 注入回执、闲时唤醒整合（并发完成合批）、挂起审批时不打断审批；定时任务无新发现安静入库；子任务审批/反问/接管卡片直连子任务不唤醒根 Session。
- [ ] **Fire-and-Steer 与续聊**：`task_update(steer)` 在运行中无缝纠偏保进度；`task_update(enqueue)` 待当前轮结束后追跑；`done` 一次性任务可原会话续聊；周期任务每次触发创建独立干净 `Conversation`；`task_cancel` 立即中止并清理未决审批。
- [ ] **系统节律纳管**：早晚简报、陪伴日记与夜间 Dreaming 均经同一 Timer → Inbox → Scheduler 触发，简报可调时间但不写聊天，拒绝被 `schedule_remove` 删除。

### 参考来源

- [Agents Are Going Async · LangChain Blog](https://blog.langchain.com/agents-are-going-async/)（2026-11-05，Sydney Runkle & Thushanth Bengre）
- [主 Agent vs 子 Agent 工具清单对比 · Today 分享原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvdHBhME4wTjNMYXk0bGJHVUt2VEZS)（2026-12-24 查阅）
- [Amiri 的工具使用 Case · Today 分享原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvSVZJajBub280b0NWSWNoSDN0cXNx)（2026-12-24 查阅）
- [RFC-0000 总体架构](../ARCHITECTURE.md) · [RFC-0001 存储域与产物](STORAGE.md) · [RFC-0002 工具面与安全门禁](TOOLS.md) · [RFC-0003 Machine 多设备协议](MACHINE.md)
