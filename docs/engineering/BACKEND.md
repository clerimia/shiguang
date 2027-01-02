# 后端分层、依赖注入与运行时边界规范

本文是拾光（ShiGuang）后端（`apps/api`）**分层职责、手动构造函数依赖注入、仓储私有边界、事务归属、多入口可信上下文与 `UserHub` 运行时保留边界**的专项权威规范。通用工程原则、生产代码规模预算、AI 协作权限与例外流程见 [STANDARDS.md](STANDARDS.md)。

> **基线说明**：运行时基线为 `221e351`，冻结与审批的后续修订以本文同版源码为准。下文的行号指向同版文件，跨版本查阅请按方法名定位。实施涉及跨层依赖变更、持久化调整或权限边界改动时，须先按 [STANDARDS.md §5](STANDARDS.md#ai-collaboration) 确认审批级别；治理路线与待决决策以 [GitHub Issues 治理索引](https://github.com/clerimia/shiguang/issues/51#issuecomment-8180451610) 为准。

---

## 1. 权威出处与状态标定

| 主题                             | 权威文档                                                           |
| -------------------------------- | ------------------------------------------------------------------ |
| 通用工程原则、规模预算与例外流程 | [STANDARDS.md](STANDARDS.md)                                       |
| 领域术语                         | [GLOSSARY.md](../../GLOSSARY.md)                                   |
| 总体四层物理拓扑与运行时映射     | [docs/ARCHITECTURE.md](../ARCHITECTURE.md)（RFC-0000）             |
| 存储域、Vault 与交付原子发布     | [docs/arch/STORAGE.md](../arch/STORAGE.md)（RFC-0001）             |
| 工具面与审批/重放矩阵            | [docs/arch/TOOLS.md](../arch/TOOLS.md)（RFC-0002）                 |
| 多 Channel 根会话与统一调度引擎  | [docs/arch/TASKS.md](../arch/TASKS.md)（RFC-0004）                 |
| Moment Stream、捕获与引用不变量  | [docs/arch/MOMENT-STREAM.md](../arch/MOMENT-STREAM.md)（RFC-0005） |
| Machine 接入与设备授权           | [docs/arch/MACHINE-ONBOARDING.md](../arch/MACHINE-ONBOARDING.md)   |
| 初见、模型故障与记忆权属         | [docs/arch/FIRST-MEETING.md](../arch/FIRST-MEETING.md)（RFC-0007） |
| 交付、版本引用与公开分享         | [docs/arch/ARTIFACTS.md](../arch/ARTIFACTS.md)（RFC-0008）         |

### 当前实现 vs 目标架构

阅读与评审后端代码时，必须明确区分以下两类状态：

| 维度           | 当前实现                                                                                                                                                                         | 目标架构（Phase 3–6 分批迁移）                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **入口到落库** | Worker Hono 路由 → `UserHub` RPC → 函数式 `repos/*`（部分业务规则内联在 `user-hub.ts`，如 `createMoment` 的附件校验与事务编排）                                                  | 默认 **Controller → `UserHub` RPC → Service → Repository**；纯规则为普通函数；简单无职责层允许省略       |
| **`UserHub`**  | 单文件 `6,261` 行（[user-hub.ts](../../apps/api/src/durable/user-hub.ts)），混装 DO 生命周期、资源装配、`createHost` 与大量业务 CRUD                                             | 保留单实例 `UserHub` DO 作为运行时与跨域协调壳（见 §8–§9），业务决策分批迁入各领域 Service               |
| **注入方式**   | 已有局部 Class + 构造函数注入样板（如 `TaskScheduler`、`TaskCoordinator`）；多数仓储与服务仍为模块级导出函数，直接传 `db`                                                        | Service 与 Repository 优先采用 **Class + 手动构造函数注入** 最小依赖；不引入 DI 容器、ORM 或通用业务基类 |
| **目录与命名** | 按技术目录平铺（`http/routes/`、`durable/repos/`、`services/`、`agent/`）；存在 2 组运行时循环依赖与多处越层导入（见 §10）                                                       | 按业务域组织并随迁移采用「领域名 + 职责后缀」（如 `moment.service.ts`）；**禁止**无关批量重命名          |
| **持久化模型** | 单人单实例 `UserHub` 内嵌 SQLite + R2 + `@earendil-works/pi-durable`（免 D1），直接维护当前 [schema.ts](../../apps/api/src/durable/schema.ts)                                    | **保持不变**：不拆第二个 DO，不引入 D1、队列中间件或历史迁移链                                           |
| **调度与审批** | 已实现三层解耦 [TaskScheduler](../../apps/api/src/durable/task-scheduler.ts)、[TaskCoordinator](../../apps/api/src/durable/task-coordinator.ts) 与 `ToolPark` + `ApprovalSignal` | **保持不变**：保留现有 Timer → Inbox → Scheduler、冻结、设备授权与审批原子协议（独立缺陷单独修复）       |

---

## 2. 两条端到端真实链路导读

### 2.1 链路 A：保存一刻（HTTP → `UserHub` RPC → Service → Repository）

```mermaid
flowchart LR
  C["Controller\nhttp/routes/moments.ts"] -->|"RPC: createMoment(body)"| H["UserHub DO\ndurable/user-hub.ts"]
H -->|"锁 + db.transaction"| S["MomentService\ndomains/moment/moment.service.ts"]
  S --> R["Repository\nrepos/moments · moment-index · threads · tags"]
  H -->|"提交后广播"| WS["WebSocket: moments.updated"]
  C -->|"waitUntil 异步"| LP["link-preview.ts → applyMomentLinkPreview"]
```

#### 当前实现 vs 目标落点逐步对照

| 步骤               | 当前实现                                                                                                                                                                                                                                             | 目标职责归属                                                                                       | 关键规则与不变量                                                                                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 鉴权与冻结守卫  | [http/app.ts](../../apps/api/src/http/app.ts#L71-L95)：`requireAuth` + 冻结中间件拦截非 `GET/HEAD` 写入并返回 `503 RECOVERY_MODE`                                                                                                                    | Worker 网关中间件（入口防御）+ `UserHub.assertOperating()`（DO 内二次兜底）                        | 外部 `RECOVERY_MODE`/`MAINTENANCE_MODE` 或粘性冻结任一成立即拒绝写入                                                                                                                    |
| 2. HTTP 校验与路由 | [routes/moments.ts](../../apps/api/src/http/routes/moments.ts#L50-L60)：`readJson(c, createMomentSchema)` 校验请求体并调用 `getHub(c.env).createMoment(body)`                                                                                        | **Controller**：只负责解析、Zod 校验、调用 RPC、映射 `410`/`201` 与触发异步任务                    | 外部速记 `/api/moments/capture`（[:L112-L259](../../apps/api/src/http/routes/moments.ts#L112-L259)）用加密捕获令牌而非 Cookie 鉴权；多文件预检全部通过后再写 R2，幂等命中时清理本次对象 |
| 3. 运行时门控与锁  | [user-hub.ts](../../apps/api/src/durable/user-hub.ts#L1576-L1587)：`await this.ready` → `this.assertOperating()` → `validateCreateInput` → `withMomentLifecycleLock` → `db.transaction`                                                              | **`UserHub`**：持有串行锁、时钟、冻结门禁、事务开启与提交后广播                                    | **绝不**唤醒 AI 推理、不建任务、不写 Outbox；广播 `moments.updated` 仅在事务提交成功且非去重/非删除时发生                                                                               |
| 4. 业务规则与顺序  | [moment.service.ts](../../apps/api/src/domains/moment/moment.service.ts) 的 `validateCreateInput` 校验附件与非空条件，`create` 处理幂等、墓碑、行内标签与裸链接                                                                                      | **Service（`MomentService`）**：集中执行非空校验、幂等/墓碑裁决与写入顺序                          | 存活记录同 `client_event_id` 返回原结果；已软删或已清除墓碑（`findTombstonedByClientEventId`）拒绝复活并返回 `deleted: true`（Controller 转 `410`）                                     |
| 5. 原子持久化      | 同一 SQLite 事务内写入 `moments`、更新 `threads.updated_at`、写 `moment_attachments`、消费 `moment_pending_uploads`、替换 `tags`/`moment_tags`、调用 `rebuildMomentFts`（[repos/moment-index.ts](../../apps/api/src/durable/repos/moment-index.ts)） | **Repository（`MomentRepository` 及域内协作）**：只做 SQL 读写、行映射与受传入 `tx` 约束的原子写入 | 任意子步骤失败则整事务回滚；R2 与 SQLite 不共享事务，速记上传失败由网关清理已上传对象                                                                                                   |
| 6. 提交后异步增强  | 路由在 `201` 返回前通过 `executionCtx.waitUntil` 调用 `fetchLinkTitle` → `hub.applyMomentLinkPreview`（[routes/moments.ts](../../apps/api/src/http/routes/moments.ts#L23-L42)）                                                                      | 网关发起异步非阻塞增强；`UserHub` 再开独立短事务回写标题/域名并更新 FTS                            | 链接预览失败不得影响已保存的一刻；预览更新同样走 SSRF 安全校验且不触发 AI                                                                                                               |

#### 沿链路改动时应修改哪一层

- **新增字段或请求参数校验**：先改 `packages/shared/src/contracts.ts`（Zod 契约），再改 Controller（`routes/moments.ts`）校验调用；仅涉及业务约束（如附件组合合法性）时放 Service。
- **调整持久化、索引或墓碑查询**：改 Repository（目标 `moment.repo.ts`，当前 `repos/moments.ts` / `repos/moment-index.ts` / `moment-lifecycle.ts`），确保仍在同一 `tx` 内完成。
- **新增写入入口（如外部 Channel 或 Agent 工具）**：新建入口层适配器负责可信上下文与响应转换，复用同一个 `UserHub` RPC / `MomentService`，**禁止**绕过锁与事务直连 `repos/moments.ts`。

#### 验证点与现有测试

- [moments.test.ts](../../apps/api/test/moments.test.ts)：
  - 附件失败整次回滚并可重放（[:L90](../../apps/api/test/moments.test.ts#L90)）
  - `happened_at` 排序、复合游标、`client_event_id` 幂等、内联标签与裸链接（[:L131](../../apps/api/test/moments.test.ts#L131)）
  - 速记 Webhook 鉴权、轮换与 multipart 安全预检（[:L416](../../apps/api/test/moments.test.ts#L416)、[:L507](../../apps/api/test/moments.test.ts#L507)）
  - 静默捕获/预览零 AI 触发与引用不改原文（[:L782](../../apps/api/test/moments.test.ts#L782)）
- [moment-lifecycle.test.ts](../../apps/api/test/moment-lifecycle.test.ts)：软删后拒绝旧 `client_event_id` 复活（[:L73](../../apps/api/test/moment-lifecycle.test.ts#L73)）、30 天窗口恢复（[:L169](../../apps/api/test/moment-lifecycle.test.ts#L169)）、GC 重试与已清除墓碑（[:L261](../../apps/api/test/moment-lifecycle.test.ts#L261)）。

---

### 2.2 链路 B：定时任务触发执行（Timer → Inbox → Scheduler → Execution）

```mermaid
flowchart TD
  A["UserHub.alarm() / tickScheduler()"] -->|"1. 幂等入队（零 LLM 阻塞）"| T["Timer: TaskScheduler.tickTriggers()"]
  T -->|"db.transaction: INSERT OR IGNORE"| I["Inbox: SQLite task_runs (status = queued)"]
  I -->|"2. 门控与领取"| S["Scheduler: TaskScheduler.drainQueue()"]
  S -->|"并发<=3 · Overlap skip · ModelGate · 复核启用/宽限"| E["UserHub.executeScheduledRun()"]
  E -->|"系统节律分派 或 startWorkerConversation()"| P["pi-durable 独立子 Conversation"]
  P -->|"afterRun"| C["TaskCoordinator.finish()"]
  C -->|"三态投递 InboxDoc + drainTasks()"| R["目标 Channel 根会话"]
```

#### 分步职责、规则与边界

| 阶段                    | 入口与代码位置                                                                                                                                                                           | 规则归属与原子性                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Alarm 唤醒入口**   | [user-hub.ts](../../apps/api/src/durable/user-hub.ts#L5178-L5228)（`alarm()`）；手动触发测试入口 `tickScheduler()`（[:L5153-L5176](../../apps/api/src/durable/user-hub.ts#L5153-L5176)） | 冻结/恢复纪元围栏（`captureOperatingFenceOrNull` / `isFenceActive`）在开头与每个副作用阶段前重复校验。依次处理：审批过期 → 已交还浏览器接管补发 → `guard.probe()` → `tickTriggers()` → `drainTasks()` → 媒体 GC → 飞书出站重试 → 系统告警 → `harness.resume()` → `syncAlarm()`。                                                                                                                                                                                                                                                        |
| **2. Timer 幂等投递**   | [task-scheduler.ts](../../apps/api/src/durable/task-scheduler.ts#L213-L305)（`tickTriggers()`）                                                                                          | 扫描到期触发器；模型处于需人工修复态（`unconfigured` / `unverified` / `auth_failed` 等）时 `skipPending()` 清空待跑队列且不触碰 `waiting` 审批。逐触发器开 `db.transaction`（经 `runGuarded` 校验恢复纪元围栏）：折叠 cron 窗口（`collapseCronWindow`）、判定宽限期（`DEFAULT_MISFIRE_GRACE_MS`）、按 `dedupe_key = trigger:<id>:<plannedAt>` 执行 `enqueueTaskRunIdempotent`、合并同触发器积压（`collapseQueuedTriggerRuns`）、推进 `next_fire_at`（`once` 同步置 `enabled=0`）并同步任务摘要。**绝不在 Alarm/Timer 内同步等待 LLM。** |
| **3. Inbox 持久化队列** | `task_runs`（`status = 'queued'`）与 `pi-durable InboxDoc`                                                                                                                               | SQLite 队列承载待拉起 Run；`InboxDoc` 承载根会话回执与子任务纠偏。两者均独立于内存状态，DO 休眠或重启后可继续消费。                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **4. Scheduler 领取**   | [task-scheduler.ts](../../apps/api/src/durable/task-scheduler.ts#L341-L472)（`drainQueue()`）                                                                                            | 领取前重查 `ModelGate`（暂时故障返回 `retryAt` 退避留队，需修复态硬跳过）与恢复纪元围栏。全局并发上限 `MAX_CONCURRENT_TASK_RUNS = 3`（仅计 `session_kind = 'task'`，`waiting` 与 `dreaming` 不占槽位）。逐条复核触发器存在/启用/宽限期/是否被 `superseded`；若同任务存在 `running`/`waiting` Run，默认 `overlap_policy = 'skip'`（保护旧审批不被强杀）；通过 `claimQueuedTaskRun` 条件更新（`queued → running`）领取后才调用 `executeTaskRun`。启动抛错时记录 `failed` 结论并归还槽位。                                                 |
| **5. 执行分派**         | [user-hub.ts](../../apps/api/src/durable/user-hub.ts#L2389-L2425)（`executeScheduledRun()`）→ `startWorkerConversation()`（[:L2427](../../apps/api/src/durable/user-hub.ts#L2427)）      | 早晚简报与陪伴日记走内置函数，`sys_dreaming` 走 `startDreaming`；其余周期/单次任务先执行 `recoverMemoryImportAttachment`（恢复导入受限上下文与原件校验），再校验恢复纪元围栏与引用交付版本，创建 `ownerless` 独立子 `Conversation`（`requestId = run.dedupe_key`），**绝不**复用旧周期上下文。                                                                                                                                                                                                                                          |
| **6. 终态三态回流**     | [extensions/tasks.ts](../../apps/api/src/agent/extensions/tasks.ts#L834-L910) → [task-coordinator.ts](../../apps/api/src/durable/task-coordinator.ts#L83-L233)                           | 定时任务默认安静入库；仅当 `user_facing_message` 非空、有发布交付或 `status === 'failed'`（且无反问）时经 `InboxDoc` 回流目标 Channel：审批挂起 → `followUp` 静默排队；忙 → `steer` 边界注入；闲 → `followUp` 唤醒合批。随后调用 `drainTasks()` 与 `syncAlarm()` 补位。                                                                                                                                                                                                                                                                 |

#### 当前实现已知细节备注（不在本规范内改代码）

- `UserHub.syncAlarm()`（[user-hub.ts](../../apps/api/src/durable/user-hub.ts#L1053)）尚未直接复用 `TaskScheduler.nextAlarmAt()`（[task-scheduler.ts](../../apps/api/src/durable/task-scheduler.ts#L174)），属于后续 P6-03 收拢范围。
- `TaskScheduler.drainQueue()` 末尾与 `executeScheduledRun()` 开头各自可能拼接一次 `Late:` 提示，属于已知轻微冗余。
- `extensions/tasks.ts:814-831` 将 `dreaming` 结束态也传入 `onTaskRunFinished`，`TaskCoordinator.finish()` 尚未显式屏蔽 `dreaming` 回调（独立缺陷 `DEF-10` 跟踪）。

#### 验证点与现有测试

- [task-scheduler.test.ts](../../apps/api/test/task-scheduler.test.ts)：幂等去重与 `once` 停用（[:L52](../../apps/api/test/task-scheduler.test.ts#L52)）、并发上限 3 FIFO（[:L110](../../apps/api/test/task-scheduler.test.ts#L110)）、`overlap = skip` 保护 `running`/`waiting`（[:L166](../../apps/api/test/task-scheduler.test.ts#L166)）、Misfire 折叠（[:L220](../../apps/api/test/task-scheduler.test.ts#L220)）、`ModelGuard` 阻断留队（[:L272](../../apps/api/test/task-scheduler.test.ts#L272)）、系统节律保护（[:L310](../../apps/api/test/task-scheduler.test.ts#L310)）、`dreaming` 不占并发槽（[:L352](../../apps/api/test/task-scheduler.test.ts#L352)）。
- [scheduler-availability.test.ts](../../apps/api/test/scheduler-availability.test.ts)：硬缺配清空待跑并保留审批（[:L330](../../apps/api/test/scheduler-availability.test.ts#L330)）、临时故障退避与跨页折叠（[:L226](../../apps/api/test/scheduler-availability.test.ts#L226)、[:L278](../../apps/api/test/scheduler-availability.test.ts#L278)）、恢复领取前二次校验（[:L434](../../apps/api/test/scheduler-availability.test.ts#L434)）、摘要失败事务回滚（[:L196](../../apps/api/test/scheduler-availability.test.ts#L196)）、恢复后 `waiting` 审批保持完整（[:L443](../../apps/api/test/scheduler-availability.test.ts#L443)）。
- [multi-channel-orchestration.test.ts](../../apps/api/test/multi-channel-orchestration.test.ts)：工具面硬剥离（[:L76](../../apps/api/test/multi-channel-orchestration.test.ts#L76)）、根会话隔离（[:L171](../../apps/api/test/multi-channel-orchestration.test.ts#L171)）、回执投递（[:L264](../../apps/api/test/multi-channel-orchestration.test.ts#L264)）、`waiting` 反问不阻塞与续聊（[:L312](../../apps/api/test/multi-channel-orchestration.test.ts#L312)）。

---

## 3. 各层职责边界与正反例

| 分层                        | 只负责                                                                                             | 禁止                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Controller（Hono 路由）** | 解析 HTTP/FormData/Header、Zod 参数校验、网关鉴权/冻结拦截、调用 `UserHub` RPC、映射状态码与响应头 | 写业务裁决、直连 SQLite/Repository、绕过 DO 持长状态、直接调用 Agent 策略或内部工具 |
| **`UserHub` DO**            | 持有单实例资源、串行锁、时钟、冻结门禁、Alarm/WS/RPC、组装依赖、开启事务与跨域协调                 | 塞入单域字段校验、正则表达式提取、长段 SQL 拼接或可独立单测的纯业务规则             |
| **Service（领域服务）**     | 业务规则、状态机约束、执行顺序、声明事务边界与一致性需求、组织本域 Repository 与注入的能力端口     | 读写 Hono `Context`、直接依赖 `Env` 全集或整个 `UserHub` 实例、越权导入他域私有仓储 |
| **Repository（领域仓储）**  | SQL 查询、参数绑定、行到领域对象映射、在调用方给出的 `tx` 或单表原子操作内完成写入                 | 决定业务返回状态码、发广播/推送/外部 HTTP、反向导入 Service 或他域生命周期协调模块  |

### 3.1 Controller 正反例

- **正例**（参考 [routes/moments.ts](../../apps/api/src/http/routes/moments.ts#L50-L60)）：

```ts
momentRoutes.post("/api/moments", async (c) => {
  const body = await readJson(c, createMomentSchema);
  const result = await getHub(c.env).createMoment(body);
  if (result.deleted) {
    return c.json(
      { error: { code: "MOMENT_DELETED", message: "记录已删除", id: result.deletedId } },
      410,
    );
  }
  scheduleLinkEnrichment(c, result.linksToEnrich);
  return c.json(result.moment, 201);
});
```

- **反例**（当前待治理样例）：[routes/memories.ts](../../apps/api/src/http/routes/memories.ts#L13) 直接导入 `isProtectedMemory` 来自 `../../durable/repos/memory`；[routes/settings.ts](../../apps/api/src/http/routes/settings.ts#L30) 直接导入 `../../agent/machine-policy`。路由层应通过共享规则模块或 `UserHub` RPC 获取裁决，不直连仓储或 Agent 内部模块。

### 3.2 `UserHub` 正反例

- **正例**：`UserHub.createMoment` 负责 `await this.ready`、`this.assertOperating()`、生命周期串行锁、事务包装与提交后 `broadcast`（[user-hub.ts](../../apps/api/src/durable/user-hub.ts#L1398-L1411)）。
- **反例**：在 `user-hub.ts` 中直接内联约 770 行 `createHost()` 闭包（[:L5487-L6257](../../apps/api/src/durable/user-hub.ts#L5487-L6257)）及数百行任务/设置/诊断业务分支，使任何领域规则改动都必须触碰同一个 6,261 行文件。

### 3.3 Service 正反例

- **正例**（目标形态，使用最小依赖端口）：

```ts
export class MomentService {
  constructor(
    private readonly deps: {
      repo: MomentRepository;
      now: () => number;
    },
  ) {}

  async create(input: CreateMomentRequest) {
    // 业务规则：正文与附件不能同时为空；幂等与墓碑判断须与写入在同一事务内完成。
    if (!input.content?.trim() && !input.attachments?.length) {
      throw badRequest("内容或附件不能为空");
    }
    return this.deps.repo.createAtomic(input, this.deps.now());
  }
}
```

- **反例**：在 Service 内接收 Hono `c.req`、直接调用 `this.hub.broadcast()`、或直接 `import { db } from ...` 绕过依赖注入导致无法在单元测试中隔离事务与时钟。

### 3.4 Repository 正反例

- **正例**：[repos/approvals.ts](../../apps/api/src/durable/repos/approvals.ts#L153-L171) 的 `settleApproval` 使用 `WHERE id = ? AND status = 'pending'` 保证并发先决胜出，并在同一 `tx` 中更新关联 Outbox 卡片；[repos/tasks.ts](../../apps/api/src/durable/repos/tasks.ts#L546) 的 `claimQueuedTaskRun` 用条件更新保证原子领取。
- **反例**（当前待治理样例）：
  - [repos/memory.ts](../../apps/api/src/durable/repos/memory.ts#L14-L24) 反向导入 `../../services/profile`；
  - [repos/moments.ts](../../apps/api/src/durable/repos/moments.ts#L8-L15) 反向导入 `../../services/link-preview`（仅需纯 URL 函数 `extractDomain`）及 `../moment-lifecycle`；
  - [repos/artifacts.ts](../../apps/api/src/durable/repos/artifacts.ts#L13) 导入 `../artifact-shares` 执行级联撤销，把跨域协调塞进了单域仓储。

---

## 4. 依赖注入、纯函数与省略空层

### 4.1 优先 Class + 手动构造函数注入

- **Service 与 Repository** 在新建或迁移时优先采用 **Class + `constructor(private readonly deps)` 手动构造函数注入**，显式列出最小依赖（如 `db` / `repo` / `now` / 单一端口回调）。
- **现有样板**：仓库内的 [TaskScheduler](../../apps/api/src/durable/task-scheduler.ts#L169-L170) 与 [TaskCoordinator](../../apps/api/src/durable/task-coordinator.ts#L54-L55) 已采用该模式，无需引入 DI 容器、装饰器、反射元数据、ORM 或通用 `BaseService`/`BaseRepository` 基类。
- **Hono 路由入口** 保持函数式路由注册风格（`new Hono<AppEnv>()`）。
- **唯一组装入口**：运行期依赖图在 `UserHub` 构造与 `openHarness()` 组装（组合根）；单元测试直接 `new XxxService(fakeDeps)` 传入替身，不依赖全局单例。

```ts
// 组合根（UserHub）按最小依赖手动组装，不把整个 UserHub 传给下层。
const momentRepo = new MomentRepository(this.db);
const momentService = new MomentService({
  repo: momentRepo,
  now: () => this.now(),
});
```

### 4.2 纯规则使用普通函数与省略无职责分层

- **无副作用纯规则**：采用普通导出函数（如 `extractDomain`、`extractInlineTags`、`extractBareUrls`、`collapseCronWindow`、`modelGate`、`classifyCommandRisk`），放在本域纯规则文件或 `lib/`，不要为了凑形态包成无状态 Class。
- **允许省略空层的条件**：当一个操作没有额外业务规则、权限校验、事务编排或跨步骤顺序（例如纯只读参数透传列表查询 `GET /api/moments/tags`），**允许**从 `UserHub` RPC 直接调用该域公开的只读查询方法，**禁止**强行编写只转发参数的空 `Service` 壳层。
- **保留各自独立生命周期**：`pi-durable` 的 Agent / Extension 生命周期（`Harness`、`ToolTask`、`GenerationTask`、`beforeTool` / `afterRun`）以及 `TaskScheduler` 的 Timer → Inbox → Scheduler 生命周期各自独立演进，不要强行塞进 HTTP 请求式的 `Service` 基类或同步调用链。

---

## 5. 目录组织与命名示例（不批量重命名存量文件）

随 Phase 3–6 分批迁移时，业务目录内采用 **「领域名 + 职责后缀」**（`kebab-case`），便于搜索与区分编辑器标签。**禁止**在无关工单中对现有文件批量重命名。

| 业务域目录（目标演进方向）       | 文件命名示例（随迁移逐步落地）                                                                   | 当前对应文件（供对照）                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `apps/api/src/domains/moment/`   | `moment.service.ts`、`moment.repo.ts`、`moment-index.repo.ts`、`moment.rules.ts`                 | `durable/repos/{moments,moment-index,moment-reads,threads,tags}.ts`、`durable/moment-lifecycle.ts` |
| `apps/api/src/domains/task/`     | `task.service.ts`、`task.repo.ts`、`trigger.repo.ts`、`task-scheduler.ts`、`task-coordinator.ts` | `durable/repos/{tasks,triggers}.ts`、`durable/{task-scheduler,task-coordinator}.ts`                |
| `apps/api/src/domains/approval/` | `approval.service.ts`、`approval.repo.ts`、`browser-handoff.repo.ts`                             | `durable/repos/{approvals,browser-handoffs}.ts`                                                    |
| `apps/api/src/domains/artifact/` | `artifact.service.ts`、`artifact.repo.ts`、`artifact-share.service.ts`                           | `durable/repos/artifacts.ts`、`durable/{artifact-publication,artifact-shares,artifact-gc}.ts`      |
| `apps/api/src/domains/memory/`   | `memory.service.ts`、`memory.repo.ts`、`memory-rules.ts`                                         | `durable/repos/memory.ts`、`services/{profile,memory-import}.ts`                                   |
| `apps/api/src/http/routes/`      | `moments.ts`、`tasks.ts`、`memories.ts`、`artifacts.ts`（维持简洁 HTTP 路由名）                  | 同左                                                                                               |

---

## 6. Repository 领域私有边界与例外

**默认原则：Repository 属于本领域私有实现。**

> **纯授权/策略规则归属**：纯规则与快照判定函数属于**领域/策略模块**（例如 [lib/approval-policy.ts](../../apps/api/src/lib/approval-policy.ts)、`machine-policy.ts` 或领域 `*.rules.ts`），**不应**沉淀在私有仓储（`repos/*.ts`）内部供路由、扩展或协调层跨层导入。当前，审批快照与参数摘要核验纯规则（`validateMachineApprovalSnapshot`、`matchesApprovedMachineArguments`、`validateMcpApprovalSnapshot`、`matchesApprovedMcpArguments`、`matchesApprovedMcpExecution` 等）已迁入 `apps/api/src/lib/approval-policy.ts`，不再由 `capabilities.ts`、`machine.ts` 或 `user-hub.ts` 从 `durable/repos/approvals.ts` 导入；仍暂存于私有仓储的纯判断函数为 `repos/capabilities.ts` 的 `isMcpToolAllowed`（`capabilities.ts:22`、`user-hub.ts:307`）与 `repos/memory.ts` 的 `isProtectedMemory`（`routes/memories.ts:13`、`memory-moment.ts:23`），在 §10 按存量债登记。

| 调用关系             | 判定         | 说明                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **组合根组装**       | 合法装配例外 | `UserHub`（组合根）可以实例化各个领域的 Repository，并仅把接口/最小方法注入对应 Service 或协调器                                                                                                                                                                                                                                                                |
| **跨域公开调用**     | 合法         | 领域 A 需要领域 B 的数据或动作时，调用领域 B 声明的公开 Service / Read 方法（如通过 `MomentReads` 读取有效一刻）                                                                                                                                                                                                                                                |
| **非法直连他域仓储** | 违规         | Controller、另一领域的 Service 或另一领域的 Repository 直接 `import` 目标领域的私有 `*.repo.ts`                                                                                                                                                                                                                                                                 |
| **跨域联合查询例外** | 须人工评审   | 如 [repos/approvals.ts](../../apps/api/src/durable/repos/approvals.ts#L209-L222) 中 `listPendingApprovals` 对 `approvals LEFT JOIN task_runs` 的只读统计查询，或 `repos/tasks.ts` 与 `repos/triggers.ts` 的摘要同步；仅当拆成两次查询会破坏一致性或产生显著性能回退时允许保留，且须按 [STANDARDS.md §5.2](STANDARDS.md#ai-collaboration) 登记六要素理由与负责域 |

> **当前存量问题（`STR-03` / `STR-04`）**：`repos/tasks.ts:23` 与 `repos/triggers.ts:6` 之间存在真实运行时循环依赖（将在 P6-02 拆解）；`lib/{errors,logger,text}.ts:1` 之间也存在基础层运行时循环依赖（独立解环）。新增代码禁止再产生任何运行时环。

---

## 7. 事务边界与跨领域原子操作

| 问题                 | 权威归属与约束                                                                                                                                                                                                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **谁提出一致性要求** | **Service / 领域协调器**（例如：“保存一刻时，正文、附件、消费待传租约、标签与 FTS 必须要么全成要么全败”；“触发器入队、推进下次时间与任务摘要必须原子”）                                                                                                                                                                                      |
| **谁执行事务**       | 持有 `SqliteDatabase` 的**组合根（`UserHub`）或受控的事务执行入口**开启 `db.transaction(async (tx) => ...)`，将 `tx: SqliteExecutor` 向下传入 Repository 方法                                                                                                                                                                                |
| **失败如何回滚**     | SQLite 事务内抛出异常自动整笔回滚（如 `scheduler-availability.test.ts:196` 验证摘要更新失败时审计与触发推进同步回滚）；R2 等外部存储**不与 SQLite 共享事务**，必须采用“先预检再上传 + 失败补偿清理 + 后台引用核验 GC”                                                                                                                        |
| **跨领域原子操作**   | 需要跨多个表/域在同一个 SQLite 事务内完成时（如删除 Artifact 同时撤销全部公开分享，或替换 Home 降级旧设备同时作废安装码），由**上层协调 Service 或 `UserHub`** 显式开启单一 `db.transaction`，依次调用各域接受 `tx` 的原子方法；**禁止**在仓储 A 内部私自调用仓储 B 的协调逻辑。新增跨领域原子事务须在评审中写明锁定范围、失败回滚与幂等键。 |

[审批原子性修复](https://github.com/clerimia/shiguang/issues/69)在 `771fa5d` 将审批和 `authorized_machine_id` 合并为一次原子写入。`7d75e03` 将快照校验迁入 [lib/approval-policy.ts](../../apps/api/src/lib/approval-policy.ts)。[createApprovalIfAbsent](../../apps/api/src/durable/repos/approvals.ts#L72-L132) 在写入 Machine 审批前调用 `validateMachineApprovalSnapshot`，重复创建时保留首次授权。

---

## 8. 四类入口的横切关注点归属

HTTP、Agent 工具、Channel Webhook 与系统定时任务**复用核心业务能力**，但可信上下文与保护机制按以下矩阵明确归属：

| 横切关注点         | HTTP 入口（`http/routes/*`）                                                                                                                                                                                                                                                                                                                                                                              | Agent 工具入口（`agent/extensions/*`）                                                                                                                                                                                                                                         | Channel 入口（`channels/feishu.ts` 等）                                                                                       | 系统任务入口（`alarm()` / `TaskScheduler`）                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **可信上下文构建** | Worker 鉴权中间件验 Cookie / Bearer / 捕获令牌，向 DO 传递已验证请求与 `correlationId`                                                                                                                                                                                                                                                                                                                    | `UserHub.resolveAgentConfig` 按 `ShiguangSessionMetaDoc` 固化 `toolSet`、`homeId`、`machineRole`、`memory_import` 边界；工具参数**不可覆盖**                                                                                                                                   | 网关/通道验签（如飞书原始 body 签名 + 解密 + 严格 `p2p` + `allowedOpenId`）后归一化入站事件                                   | `task_runs` 固化 `authorized_machine_id`、`authorized_machine_role` 与导入原件引用，**禁止**信任模型或回退到默认 Home |
| **冻结检查**       | `http/app.ts:71-95` 拦截非 `GET/HEAD` 返回 `503`；DO 内 `assertOperating()` 二次兜底                                                                                                                                                                                                                                                                                                                      | `createHost` 内 MCP 发现/调用与 `onTaskRunFinished` 检查 `operatingFrozen`；`observeCommits` 顶部早退                                                                                                                                                                          | 与 HTTP 同走冻结门禁；冻结期拒绝新建入站并停止 `dispatchDueOutbound`                                                          | `syncAlarm` 冻结时删 Alarm；`alarm()` 开头及每个副作用阶段前重复检查恢复纪元围栏（`isFenceActive`）                   |
| **幂等保证**       | 业务提交携带 `client_event_id`；Chat 使用 `requestId` + `tx.submissionByRequest`                                                                                                                                                                                                                                                                                                                          | 变更类工具禁止标 `replay: "safe"`；`publish_artifact` 与写入靠版本/幂等键                                                                                                                                                                                                      | `channel_events` 唯一约束（`claimInboundChannelEvent`）+ `sendChat` `submissionByRequest`；出站无去重键先落 `unknown_outcome` | `task_runs.dedupe_key = trigger:<id>:<plannedAt>` 唯一索引 `INSERT OR IGNORE`；`once` 同事务停用                      |
| **设备授权**       | 设置/管理面按角色校验；拒绝越权修改 `companion` 角色或未授权 `view` 连接                                                                                                                                                                                                                                                                                                                                  | 分阶段校验：首次创建审批、唤醒 `beforeTool`（`capabilities.ts:528-543` 对 Machine 重查 `machineNodes()` + `taskBrowser`/`taskMachine`）及工具 `execute` 复核设备与能力，`dispatchMachineRpc` 在发送前复核信任档位和审批，`MachineRuntime.call` 核对当前连接与方法（详见 §8.1） | 不直接操控设备；审批/接管卡片投影至目标 Channel，操作直连子任务                                                               | 恢复执行前重新核验绑定设备；`memory_import` 强制 `authorized_machine_id = null`                                       |
| **审批挂起与恢复** | 列表读取 `GET /api/approvals`（`UserHub.listApprovals`，纯只读，无结算或广播）；详情读取 `GET /api/approvals/:approvalId`（`UserHub.getApproval`，遇过期 `pending` 审批会经 `finalizeApproval` 结算为 `expired` 并广播 `approval.resolved`）；提交决议用 `POST /api/approvals/:approvalId/resolve`（`202`，[routes/chat.ts](../../apps/api/src/http/routes/chat.ts#L45-L57)）调 `UserHub.resolveApproval` | 首次 `beforeTool` 经 `api.memo` 固化 `gate`/`approvalId`/`expiresAt` → 原子写 `approvals` → 返回 `{ sleep: { signals, until } }` 零算力休眠；唤醒后以 SQLite 终态为准并复核快照摘要与当前权限/设备能力（详见 §8.1）                                                            | 飞书等端只投递审批深链与终态卡，确认动作仍走统一审批接口与 `ApprovalSignal`                                                   | 审批超时过期独立于 `alarm()` 步骤 2 执行，不受模型熔断门控阻塞；`overlap = skip` 保护 `waiting` 旧 Run                |
| **失败处理**       | 抛 `ApiError` 由 `app.onError` 统一转为脱敏结构化响应并记录 `correlationId`                                                                                                                                                                                                                                                                                                                               | 返回结构化错误给模型，禁吞掉权限/校验异常；关键运行时失败经 `observeCommits` → `handleRunFailure` 幂等落库                                                                                                                                                                     | 入站失败按 30s 状态可 reclaim；出站 `429`/`503`/断网指数退避，丢回执无去重键进入 `unknown_outcome` 待人工对账                 | 领取后启动抛错写 `failed` 并归还并发槽；需人工修复的模型故障清空待跑队列，临时故障留队退避                            |

### 8.1 审批、绑定与当前权限/能力校验分段矩阵

实际链路分为五个责任阶段，分别核验 **请求形态**、**原始授权快照与完整参数摘要（`_scope_digest`）** 以及 **当前权限/设备能力**（注：详情读端点含惰性过期结算副作用）：

| 阶段                                 | 代码入口与负责方                                                                                                                                                                                                                                                                                                                                           | 校验类型                                   | 实际检查项                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 未在本阶段做的事                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **1. HTTP 读取/提交**                | [routes/chat.ts](../../apps/api/src/http/routes/chat.ts#L45-L57) → [user-hub.ts](../../apps/api/src/durable/user-hub.ts#L2188-L2202)                                                                                                                                                                                                                       | 请求形态校验（详情读含惰性过期结算）       | `GET /api/approvals`（`UserHub.listApprovals`，`user-hub.ts:2188-2191`）为**纯只读**列表查询，不改状态也不广播；`GET /api/approvals/:approvalId`（`UserHub.getApproval`，`user-hub.ts:2193-2202`）命中 `pending && expires_at <= now` 时会调用 `finalizeApproval(id, "expired", now)` 原子结算为 `expired` 并在 `result.changed` 时广播 `approval.resolved`；`POST /api/approvals/:approvalId/resolve` 使用 `approvalResolveSchema.strict()` 提交决议并返回 `202`                                                                                                                                                                                                                                               | 列表读零副作用；详情读不做绑定判定或设备在线探测    |
| **2. 首次 `beforeTool`（挂起前）**   | [extensions/capabilities.ts](../../apps/api/src/agent/extensions/capabilities.ts#L276-L404)（另 [memory-moment.ts](../../apps/api/src/agent/extensions/memory-moment.ts#L453-L463) 仅查导入/`dreaming` 白名单）                                                                                                                                            | 原始授权 + 首次目标核验                    | 先查 `TOOL_SETS[meta.toolSet]` 与 `memory_import` 白名单；Machine 经 `evaluateMachineApproval` → `taskMachine`/`taskBrowser` → `resolveMachineTarget` 校验绑定设备在线/能力并 `api.memo` 固化 `machineGate`（含 `scopeDigest`）；核验 `gatedNodeId === meta.homeId`；`createApprovalIfAbsent`（[repos/approvals.ts](../../apps/api/src/durable/repos/approvals.ts#L72-L132)）验证快照后单条原子 `INSERT OR IGNORE`（内部持久化 `_scope_digest`，公开卡片经 `sanitizeApprovalPublicPayload` 剥离内部摘要并按白名单裁剪）并返回 `{ sleep }`                                                                                                                                                                       | `memory-moment.ts` 的 `beforeTool` 不查设备         |
| **3. 主人决议（RPC）**               | [user-hub.ts](../../apps/api/src/durable/user-hub.ts#L2217-L2343)（`resolveApproval`）                                                                                                                                                                                                                                                                     | **原始授权快照** + MCP 允许清单            | 查 `pending` 与 `expires_at`（过期时结算为 `expired`、`syncAlarm`、`harness.resume()` 并抛 `409`）；校验可编辑字段（`mcp_call` 校验 `arguments_json` 对象格式）；批准时 **Machine** 读取 `boundRun`（不回退父 Task 默认设备）并调 `validateMachineApprovalSnapshot`（`requireScopeDigest: true, requireActiveRun: true`）；**MCP** 调 `validateMcpApprovalSnapshot`、复核 `isMcpToolAllowed` 及可选 `authorized_machine_id` 漂移；**先** `harness.signal` 确认 `"delivered"`，**再** `finalizeApproval` 与 `reopenWaitingRun`                                                                                                                                                                                   | **不**探测目标设备当前在线状态或当前 `capabilities` |
| **4. 唤醒 `beforeTool`（恢复分支）** | [extensions/capabilities.ts](../../apps/api/src/agent/extensions/capabilities.ts#L406-L546)                                                                                                                                                                                                                                                                | 原始授权 + 当前权限 / 设备能力             | 读 `ApprovalSignal` 并 `finalizeApproval` 锁定 SQLite 终态 `approved`；**MCP**：`validateMcpApprovalSnapshot` + `matchesApprovedMcpArguments`（核对完整参数摘要）+ 重拉 `listMcpServersInfo()` 复核 `isMcpToolAllowed`（并校验编辑后的 `arguments_json`）；**Machine**：`validateMachineApprovalSnapshot` + `matchesApprovedMachineArguments`（核对快照、上下文与摘要），并**重拉 `host.machineNodes()` 调用 `taskBrowser` / `taskMachine`（[:L528-L543](../../apps/api/src/agent/extensions/capabilities.ts#L528-L543)）** 复核存在、角色、启用、在线与能力                                                                                                                                                    | 不重新弹出第二次审批卡                              |
| **5. 实际执行前（`execute` → RPC）** | [extensions/machine.ts](../../apps/api/src/agent/extensions/machine.ts) → [user-hub.ts](../../apps/api/src/durable/user-hub.ts#L4998-L5039)（`callMachineRpc` / `dispatchMachineRpc`）/ [:L5788-L5866](../../apps/api/src/durable/user-hub.ts#L5788-L5866)（`callMcpTool`）→ [machine-runtime.ts](../../apps/api/src/durable/machine-runtime.ts#L181-L210) | **当前设备/能力** + **最终 MCP 授权/参数** | Machine `execute` 重拉 `machineNodes()` 并经 `resolveMachineTarget`（[machine-policy.ts](../../apps/api/src/agent/machine-policy.ts#L70-L117)）复核存在、角色、启用、在线与 `method` 能力；写/执行/浏览器工具另检权限收紧时无 `approvalId` 即拒；`dispatchMachineRpc` 重新读取设备，按 [assertTaskDispatch](../../apps/api/src/agent/machine-policy.ts#L202-L231) 校验任务当前所需的审批、授权设备、工具、有效期和关联 Run；`MachineRuntime.call` 最终查活跃 socket 与 `methods`（`handoff` 含 `view.release`）。MCP `callMcpTool` 在实际外呼前再次校验 `assertOperating()`、`isMcpToolAllowed`、`validateMcpApprovalSnapshot`、`matchesApprovedMcpExecution`（编辑后 `arguments_json` 为权威）及服务连接未变更 | 不重新弹出第二次审批卡                              |

#### 冻结与审批的关键时序

- [导入鉴权](../../apps/api/src/http/middleware.ts#L90-L123)在异步读取会话版本前记录运行代际。鉴权结果优先返回。导入沿用入口代际，在解析前、上传前和提交时复核。已保存的原件与笔记保留，跨恢复周期的旧请求不能启动整理。
- 日记与简报把同一次运行的代际检查传给 [ModelGuard](../../apps/api/src/durable/model-guard.ts#L246-L305)。模型解析后、发起推理前，以及成功或失败的记账事务内均须复核。手动 Dreaming 以 Run 和会话关联提交为受理点，提交后遇冻结则停止启动，由恢复对账处理该 Run。
- 无参数 MCP 调用的审批卡默认显示 `{}`。请求中没有编辑字段时沿用原始参数。已持久化的编辑记录和唤醒信号须符合工具的可编辑范围，无法解析时拒绝执行。主人操作的 Web 卡片和审批详情可携带编辑值，Inspector、外部通知和日志不应携带这些值。

#### 目标要求 vs 当前已测试验证行为

- **已验证（有对应测试）**：审批绑定快照与单条原子创建、完整参数摘要（`_scope_digest`）与脱敏、多 Run 隔离、绑定漂移 `409`、并发确认只执行一次、已取消/移除/替换 Home 后不回退执行、离线不改机不重放、48h 过期不执行（[machine-approval.test.ts](../../apps/api/test/machine-approval.test.ts)、[approval-policy.test.ts](../../apps/api/test/approval-policy.test.ts)）；MCP 挂起期间吊销允许清单在恢复时拦截、信任收紧后未审批高危 `machine_exec` 被拒（[capabilities-extension.test.ts](../../apps/api/test/capabilities-extension.test.ts)）。
- **目标方向（尚未完成模块收拢）**：纯审批策略函数已从 `repos/approvals.ts` 迁入 `apps/api/src/lib/approval-policy.ts`（`#69` / `7d75e03`）；仍位于 `repos/capabilities.ts`（`isMcpToolAllowed`）和 `repos/memory.ts`（`isProtectedMemory`）的纯规则待上提至领域策略模块（见 §6 与 §10 D-05 / D-13 / D-15），解除扩展与路由对私有仓储文件的直接导入。

相关核心测试入口：[machine-approval.test.ts](../../apps/api/test/machine-approval.test.ts)、[machine-extension-isolation.test.ts](../../apps/api/test/machine-extension-isolation.test.ts)、[capabilities-extension.test.ts](../../apps/api/test/capabilities-extension.test.ts)、[import-recovery.test.ts](../../apps/api/test/import-recovery.test.ts)、[feishu-inbound.test.ts](../../apps/api/test/feishu-inbound.test.ts)、[messaging-outbound.test.ts](../../apps/api/test/messaging-outbound.test.ts)、[recovery-mode.test.ts](../../apps/api/test/recovery-mode.test.ts)、[browser-takeover.test.ts](../../apps/api/test/browser-takeover.test.ts)。

---

## 9. `UserHub` Durable Object 保留职责清单

重构目标是把单域业务决策迁出，**保留单个 `UserHub` DO** 作为有状态运行时核心与组合根，不拆第二个 DO。以下九类职责必须留在 `UserHub`：

1. **初始化与冷启动**：`constructor`、`ctx.blockConcurrencyWhile`、数据库建表/兼容、外部 `RECOVERY_MODE` 粘性冻结落库、未冻结时 seed 与设备引导。
2. **实例资源持有**：`ctx.storage`（`DurableObjectSqliteDatabase`）、`Env` 绑定（`MEDIA` / `BACKUP_BUCKET`）、逻辑时钟（测试推进偏移）与进程内 `diagnosticEvents` 环形缓冲。
3. **DO RPC 外观面**：保持与 Worker Hono 网关契约兼容的全部公共 RPC 方法签名（转发给各领域 Service 或协调器）；注：审批读取语义中 `listApprovals`（[user-hub.ts](../../apps/api/src/durable/user-hub.ts#L2188-L2191)）为纯只读查询，而 `getApproval`（[:L2193-L2202](../../apps/api/src/durable/user-hub.ts#L2193-L2202)）在遇到已过期的 `pending` 审批时会触发惰性结算 `finalizeApproval(id, "expired", now)` 并在状态变更时广播 `approval.resolved`。
4. **Alarm 管理**：`alarm()` 主循环、`syncAlarm()` 统一计算并串行写入/删除 `ctx.storage.{set,delete}Alarm`（冻结时必须删 Alarm）。
5. **WebSocket 与保活**：`fetch()` 分流 `/ws`、`/api/machine/ws`、视觉接管 `/view`，注册 `setWebSocketAutoResponse("ping","pong")`、管理 Hibernation attachments 与 `webSocketMessage`/`Close`/`Error`。
6. **串行队列**：`avatarQueue`、`momentLifecycleQueue`、`artifactLifecycleQueue`、`recoveryQueue`、`alarmQueue` 等跨请求内存串行化锁。
7. **休眠恢复与冻结控制**：`operatingFrozen` 状态门禁、`getRecoveryStatus` / `freezeRecovery` / `reconcileRecovery` / `unfreezeRecovery`、断开所有活跃设备/视图连接与重开 `Harness`。
8. **持久运行时宿主**：`openHarness()`、`Harness.open`、`observeCommits` 失败监听、`harness.signal`、`harness.abort*`、`harness.resume()` 与 `waitUntilQuiescent`。
9. **依赖组装与跨域协调**：作为组合根装配 `TaskScheduler`、`TaskCoordinator`、`MachineRuntime`、`ModelGuard` 与各领域 Service；协调跨 SQLite 与 `Harness` / `R2` / `Channel` 的事务外时序与幂等键。

### 反例：Service 绝不能接收整个 `UserHub` 实例

```ts
// 反例：把整个 DO 实例传入 Service
export class BadTaskService {
  constructor(private readonly hub: UserHub) {} // 违规！

  async cancel(id: string) {
    // Service 借此随意调用广播、Alarm、Recovery、R2、甚至无关域的方法，
    // 边界完全失守，单测也必须构造完整 Durable Object。
    await this.hub.freezeRecovery("...");
    await this.hub.broadcast({ type: "tasks.updated" });
  }
}

// 正例：缩小为最小依赖端口（参考 TaskCoordinatorDeps）
export interface TaskServiceDeps {
  db: SqliteDatabase;
  now: () => number;
  drainTasks: () => Promise<unknown>;
  syncAlarm: (force?: boolean) => Promise<void>;
  syncTaskParts: (id: string) => Promise<void>;
}

export class TaskService {
  constructor(private readonly deps: TaskServiceDeps) {}
}
```

---

## 10. 供 P2-03 判定的合法与非法依赖样例

以下样例基于同版源码与目标架构边界整理，供 P2-03 自动依赖检查脚本作为规则判定基准（含装配例外、已收口项、违规原因与建议修改方向）。**任何存量跨层导入纯规则函数的现状均标注为待收口/非法，不作为合法惯例：**

| 编号 | 判定                            | 调用方 → 目标（真实路径样例）                                                                                                                                    | 理由 / 违规原因                                                                                                                                           | 建议修改方向                                                                          |
| ---- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| D-01 | **合法**                        | `apps/api/src/http/routes/moments.ts` → `apps/api/src/durable/user-hub.ts`（`getHub`）                                                                           | 符合无状态 Worker 网关 → `UserHub` DO RPC 转发架构                                                                                                        | 保留                                                                                  |
| D-02 | **合法装配**                    | `apps/api/src/durable/user-hub.ts` → `repos/*`、`services/*`、`agent/*`、`channels/*`                                                                            | `UserHub` 是组合根，负责组装依赖并注入最小端口（须防止业务决策继续堆入）                                                                                  | 保留装配边；业务决策迁出到领域 Service（`STR-02`）                                    |
| D-03 | **合法**                        | `apps/api/src/*` → `@shiguang/shared` 公开入口                                                                                                                   | 契约单向依赖，`packages/shared` 零反向依赖 `apps/*`                                                                                                       | 保留；禁止穿透引用 `packages/shared/src/*` 私有源码                                   |
| D-04 | **合法（仅类型）**              | `apps/api/src/services/*.ts` → `import type { SqliteExecutor } from "../durable/sqlite"`                                                                         | 仅类型约束无运行时耦合                                                                                                                                    | 后续可将 `SqliteExecutor` 下沉至基础设施类型文件以消除 `type` SCC                     |
| D-05 | **非法（越层）**                | `apps/api/src/http/routes/memories.ts:13` → `apps/api/src/durable/repos/memory.ts`（`isProtectedMemory`）                                                        | Controller 绕过 `UserHub` / Service 直连仓储层                                                                                                            | 将纯规则 `isProtectedMemory` 上提至 `@shiguang/shared` 或领域纯规则模块               |
| D-06 | **非法（越层）**                | `apps/api/src/http/routes/settings.ts:30` → `apps/api/src/agent/machine-policy.ts`                                                                               | HTTP 路由直接依赖 Agent 策略内部模块                                                                                                                      | 由 `UserHub` RPC 暴露或抽为共享校验纯函数                                             |
| D-07 | **非法（反向）**                | `apps/api/src/durable/repos/memory.ts:24` → `apps/api/src/services/profile.ts`                                                                                   | 仓储层反向依赖服务层                                                                                                                                      | 将纯 Markdown 校验与默认常量移至领域纯规则模块                                        |
| D-08 | **非法（反向）**                | `apps/api/src/durable/repos/moments.ts:8` → `apps/api/src/services/link-preview.ts`（`extractDomain`）                                                           | 仅因纯 URL 解析函数放在 `services/`，导致仓储反向依赖服务层                                                                                               | 将 `extractDomain` 下沉至 `lib/` 或 Moment 纯规则模块                                 |
| D-09 | **非法（协调侵入）**            | `apps/api/src/durable/repos/artifacts.ts:13` → `apps/api/src/durable/artifact-shares.ts`                                                                         | 单域仓储内执行跨域级联撤销分享                                                                                                                            | 由 `ArtifactService` 或 `UserHub` 在同一 `tx` 内顺序协调两个域                        |
| D-10 | **非法（反向组装）**            | `apps/api/src/services/recovery.ts:5-12` → `durable/{backup-coordinator,migrations,moment-index,schema}`                                                         | `services/` 反向组装多个 DO 内部模块，依赖方向倒置                                                                                                        | 明确恢复协调器归属，由组合根注入所需接口或迁入恢复领域目录                            |
| D-11 | **非法（运行时环）**            | `apps/api/src/durable/repos/tasks.ts:23` ↔ `apps/api/src/durable/repos/triggers.ts:6`                                                                            | 仓储层双向运行时依赖，违背无环约束                                                                                                                        | 拆离共享状态更新或由 `TaskScheduler` / `TaskService` 串联（P6-02）                    |
| D-12 | **非法（运行时环）**            | `apps/api/src/lib/errors.ts:1` → `logger.ts:1` → `text.ts:1` → `errors.ts`                                                                                       | 基础工具层运行时循环依赖                                                                                                                                  | 抽取基础类型/截断工具切断环                                                           |
| D-13 | **非法（存量待收口）**          | `apps/api/src/agent/extensions/capabilities.ts:22` → `durable/repos/capabilities.ts`（`isMcpToolAllowed`、`type SkillLoadResult`）                               | 工具扩展仍直接导入私有仓储文件中的纯规则 `isMcpToolAllowed`（原审批纯策略函数已迁入 `lib/approval-policy.ts`，不再从 `repos/approvals.ts` 导入）          | 将 `isMcpToolAllowed` 上提至领域/策略模块，运行时读写与类型契约经 `ShiguangHost` 注入 |
| D-14 | **需收口**                      | `apps/api/src/services/{connection-test,model-runtime}.ts` → `apps/api/src/agent/{pi-providers,model-catalog}.ts`                                                | `services/` 与 `agent/` 双向运行时依赖                                                                                                                    | 明确模型目录/Provider 为底层适配，或将运行时解析迁入同一模型领域目录                  |
| D-15 | **非法（存量待收口）**          | `apps/api/src/agent/extensions/memory-moment.ts:23` → `apps/api/src/durable/repos/memory.ts`（`isProtectedMemory`）                                              | 工具扩展直连私有仓储以获取纯保护路径规则                                                                                                                  | 将 `isProtectedMemory` 上提至共享/领域纯规则模块，与 D-05 合并收口                    |
| D-16 | **已收口（`#69` / `7d75e03`）** | `user-hub.ts:177-188`、`capabilities.ts:23-40`、`machine.ts:25-29`、`machine-policy.ts:10-14`、`repos/approvals.ts:3-12` → `apps/api/src/lib/approval-policy.ts` | 纯审批快照与参数摘要策略函数已从私有仓储 `repos/approvals.ts` 迁入独立纯策略模块 `lib/approval-policy.ts`，`repos/approvals.ts` 仅保留 SQL 持久化与行映射 | 保持；新增纯审批规则统一写入 `lib/approval-policy.ts`，禁止回流仓储层                 |

---

## 11. 人工复核清单（沿两条真实链路）

维护者评审后端改动（尤其是涉及 Moment 写入、定时调度、审批、设备授权或 `UserHub` 拆分时），逐项确认：

1. **职责位置正确**：新增 HTTP 校验在 Controller、规则与顺序在 Service、原子 SQL 在 Repository、锁/Alarm/WS/广播在 `UserHub`，没有空转发层或越层导入。
2. **依赖最小且单向**：未向 Service 传入整个 `UserHub`；未引入新的运行时环；跨领域联合查询或跨领域原子事务已说明理由并获人工确认。
3. **保存一刻零污染**：重放存活 `client_event_id` 幂等、软删/清除墓碑拒绝复活、附件失败整笔回滚、成功仅广播一次、绝不触发 AI。
4. **调度与审批安全**：Alarm 仅做幂等入队不阻塞 LLM；`overlap = skip` 不强杀 `waiting` 审批；硬缺配不积压且不中断既有审批；设备绑定与 `memory_import` 受限工具在恢复执行前仍做二次校验；审批先发 `Signal` 再落终态。
5. **冻结门禁不断链**：新增写入/调度/外发/WS 路径均受网关与 `UserHub.operatingFrozen` 双层保护。
6. **测试与证据齐全**：改动对应链路时同步运行并引用 §2.1 / §2.2 / §8 所列真实测试文件；涉及独立缺陷修复或产品语义变化时，按 [STANDARDS.md §5.1](STANDARDS.md#ai-collaboration) 独立交付。
