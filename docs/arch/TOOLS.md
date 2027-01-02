# RFC-0002：工具分层、延迟加载、压缩友好与安全门禁契约

| 字段           | 值                                                                                                                    |
| :------------- | :-------------------------------------------------------------------------------------------------------------------- |
| **RFC 编号**   | `RFC-0002`                                                                                                            |
| **状态**       | Accepted                                                                                                              |
| **覆盖范围**   | `apps/api/src/agent`、`apps/api/src/lib/machine-risk.ts`、`packages/shared`                                           |
| **所属总架构** | [RFC-0000 总体架构](../ARCHITECTURE.md)                                                                               |
| **关联 RFC**   | [RFC-0001 存储域与产物](STORAGE.md) · [RFC-0003 Machine 多设备协议](MACHINE.md) · [RFC-0004 任务编排与调度](TASKS.md) |
| **更新日期**   | `2026-12-24`                                                                                                          |

> 本文关键词 **必须（MUST）**、**禁止（MUST NOT）**、**应该（SHOULD）**、**可选（MAY）** 遵循 RFC 2119 语义。

> **实现状态校准（部分实现 · 存在冲突 · `HD-08` 待人工确认）**：本文描述目标工具面协议，不代表全部目标工具已按本文命名或延迟加载模型落地。当前代码（`cf86762`：`apps/api/src/agent/profile.ts`、`pi-extension.ts`、`extensions/*.ts`）现状为：
>
> - **全量注册目录（去重共 31 个工具，`ALL_SHIGUANG_TOOL_NAMES`）**：记忆与拾光 5 个（`moment_search` / `memory_list` / `memory_read` / `memory_write` / `memory_delete`）、任务与定时及交互 12 个（`task_*` 5 + `schedule_*` 5 + `send_message` / `report_result`）、通用能力 5 个（`web_search` / `web_fetch` / `mcp_list_tools` / `mcp_call` / `skill_load`）、交付 3 个（`publish_artifact` / `list_artifacts` / `read_artifact`）、设备 6 个（`device_list` / `machine_list` / `machine_read` / `machine_write` / `machine_exec` / `machine_browser`）。
> - **单次运行可见子集（经 `toolsForSet` 按剖面与设备在线态裁剪）**：`channel_root` 为 24 个（不含 `memory_delete` 与 6 个设备工具）；`task` 为 25 个（不含 `task_*` 5 个与 `memory_delete`；`machineOnline === false` 时再隐藏 6 个设备工具，可见 19 个）；`dreaming` 为 7 个；`memory_import` 受限任务（`MEMORY_IMPORT_TOOL_NAMES`）仅 4 个。
> - **已实现**：`channel_root` / `task` / `dreaming` 执行剖面隔离与主子硬剥离、`memory_import` 受限工具集、`task_*` 5 件套、`schedule_*` 5 件套、`publish_artifact` / `list_artifacts` / `read_artifact`（含 `expected_sha256`）、`web_search` / `web_fetch` / `moment_search`、`skill_load`、`send_message` / `report_result`、`device_list`、审批挂起（`ApprovalSignal` / `BrowserHandoffSignal`）与写操作禁用 `replay: "safe"`。
> - **实际注册与目标差异（存在冲突 / 待人工确认 `HD-08`）**：实际注册为独立 `memory_list / memory_read / memory_write / memory_delete`（非复合 `memory(command)`）、`machine_list / machine_read / machine_write / machine_exec / machine_browser`（非 Home 直出 `ls/read/write/edit/delete/glob/grep/exec` + `device_invoke`）、`mcp_list_tools / mcp_call`（非 `tool_search / tool_call` + 动态 `mcp_*`）。
> - **尚未实现**：`tool_search` / `tool_call` 延迟发现目录、`ask_user`、`vault_read` / `vault_save`、`system_config`、`read_artifact` 行分页 / `query + contextLines` / `jsonPointer`、云端 30KB 溢写至 R2 `agent/tool-results/`。
> - 按 `HD-08` 决策边界，当前维持已批准的实际工具面、权限与审批策略，不因文档校准擅自变更协议；完整逐项对照见 [GitHub Issue #66](https://github.com/clerimia/shiguang/issues/66)。

---

## 1. 摘要（Summary）

本 RFC 定义拾光暴露给 LLM 的完整工具面架构：采用 **Core 常驻 + Deferred 延迟加载（`tool_search` / `tool_call`）** 两层模型与 **主子工具硬剥离**（各 Channel 根会话作为纯轻大脑 Orchestrator 只持有沟通、检索、轻交付与任务/定时调度；Home 在线直出的 7 文件原语 + 增强 `exec` 与 Companion `device_list` / `device_invoke` 全部下沉至单一通用后台 Task Worker）；将同域分散工具收拢为复合原语（如 `memory(command)`）；并确立增强读取、压缩友好元数据、执行剖面权限、HITL 审批与副作用不可重放等硬性契约。

---

## 2. 动机（Motivation）

随着能力扩展（多设备、浏览器、Vault、Skills 与动态 MCP Server），平铺暴露所有工具会导致四个典型退化：

1. **工具声明膨胀**：数十个低频或 MCP 工具挤占系统提示词，稀释核心原语命中率并推高每轮 Token 成本。
2. **Home 与 Companion 错配**：高频使用的 Bot 专属常驻电脑若每次都要经过多跳设备发现会拖慢执行；而按需在线的异构个人设备若平铺展开全部能力又会造成工具爆炸。
3. **长输出与长会话退化**：整文件读取和大段命令输出冲垮上下文窗口；Compaction 后丢失关键文件路径、产出物版本与已核实事实。
4. **副作用重放与主对话污染风险**：变更类工具若错误标记 `replay: "safe"`，断线重连会导致重复写删或重复执行命令；若主对话直接挂载文件与 Shell 工具，模型容易在永久连续根会话里顺手翻文件、跑命令，迅速污染上下文并阻塞用户交互。

---

## 3. 目标与非目标（Goals & Non-Goals）

### 目标

- 固定紧凑的常驻核心工具集，不随 MCP 连接器或 Companion 设备数量线性膨胀。
- 收拢 `memory_*` 散工具为单一复合 `memory(command)`。
- 统一 `read` 与 `read_artifact` 的增强读取能力（行分页、页内搜索、`jsonPointer`、多模态/校验）。
- 明确定义三种执行剖面（`channel_root` / `task` / `dreaming`）的硬性主子边界、HITL 触发条件与副作用重放禁令（一次性 Task 与定时 Routine 共享统一 `task` 剖面与设备信任模型）。

### 非目标

- 照搬多租户 SaaS 的高数量工具目录（如电话呼叫、头像批次生成、4 个独立时间工具）。
- 将内部健康探测与字节拉取 RPC（`stat`、`read_artifact_bytes`）暴露给 LLM。
- 为不同操作系统维护割裂的模型侧工具命名。

---

## 4. 详细设计（Specification）

### 4.1 六条设计不变量

1. **高频常驻，低频延迟**：只有高频核心原语常驻上下文；低频管理、个人协管设备、Vault 与全部动态 MCP 工具**必须**归入延迟目录，经 `tool_search` → `tool_call` 按需加载。
2. **主子硬剥离，单层扁平**：各 Channel 根会话（Orchestrator）**禁止**挂载任何 Home 文件/`exec` 与 Companion 设备/浏览器工具；后台 Task Worker **禁止**挂载 `task_start / task_update / task_cancel` 等后台派发操控工具（严格 1 层扁平，详见 [RFC-0004](TASKS.md)）。
3. **同域复合收拢**：同一数据域内高度内聚的读写操作收拢为带 `command` / `action` 的复合工具，避免 CRUD 碎片化。
4. **协议统一、工具分层**：底层仅一套 [Machine](MACHINE.md) 协议，在后台 Task Worker 侧区分 Home 直出原语与 Companion 设备桥。
5. **压缩友好为一等契约**：30KB 溢写、增强精读、`Artifact Index`、`note` 与 `status_label` 共同保障长程任务不失真。
6. **副作用显式安全**：所有变更类工具（含任务派发、纠偏、中止与定时写操作）**禁止**标记 `replay: "safe"`。

### 4.2 常驻核心工具（Core）

常驻工具按执行剖面挂载（主对话与后台任务硬剥离；Home 直出组**仅在后台 Task Worker 且 `primary` Home 节点在线时动态挂载**，离线或未配置时自动隐藏）：

| 分组                  | 归属剖面                                | 工具名                                                                                   | 规范与关键契约                                                                                                                                                                                                                                                                                                  |
| :-------------------- | :-------------------------------------- | :--------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **网页与轨迹**        | 根会话 + 后台 Task                      | `web_search`、`web_fetch`、`moment_search`                                               | 公开网页搜索与正文抓取；`moment_search` **必须**严格只读第 1 层拾光原始轨迹                                                                                                                                                                                                                                     |
| **复合记忆**          | 根会话 + 后台 Task                      | `memory`                                                                                 | 收拢原 `memory_list/read/write/delete` 为单一复合工具：`command: view \| search \| create \| str_replace \| insert \| delete \| rename \| history`；支持 `view_range` 行范围与乐观锁（冲突拒绝并回传最新内容）；所有 Bot 工具禁止改写 `SOUL.md` 和主人明确兴趣，见 [RFC-0007](FIRST-MEETING.md)                 |
| **私有交付**          | 根会话 + 后台 Task                      | `publish_artifact`、`list_artifacts`、`read_artifact`                                    | `publish_artifact` 是进入 [RFC-0001](STORAGE.md) `Artifacts` 的唯一写入入口，固化版本号及 `source_machine_id` / `source_machine_path`（根会话仅用于3000 字以内的轻量自包含文本直发，长文档与从设备拉取统一交后台 Task）；`read_artifact` 支持行分页、`query + contextLines`、`jsonPointer` 与 `expected_sha256` |
| **后台任务 5 件套**   | **仅根会话独有**                        | `task_start`、`task_list`、`task_get`、`task_update`、`task_cancel`                      | 非阻塞派发（支持 `effort` / `expected_outputs` / `prior_artifact_refs`）、跨端检索、查详情、中途纠偏（`steer` / `enqueue` 及一次性 `done` 任务续聊）与硬中止；详见 [RFC-0004](TASKS.md) §4.6                                                                                                                    |
| **定时触发 5 件套**   | 根会话 + 后台 Task                      | `schedule_list`、`schedule_get`、`schedule_create`、`schedule_update`、`schedule_remove` | 统一管理 `once`（单次预约）与 `cron`（周期）触发器及 `target_channel`；对话中创建周期任务先预览频率与未来触发时刻再 `confirm: true` 落库；禁止删除 `is_system = true` 的系统节律；废除独立 `set_follow_up` 与 `create_routine`                                                                                  |
| **Home 专属电脑直出** | **仅后台 Task 独有**（Home 在线时挂载） | `ls`、`read`、`write`、`edit`、`delete`、`glob`、`grep`、`exec`                          | 默认直达 Home 持久工作台。`read` 支持行分页、`query + contextLines`、`jsonPointer` 与图片多模态；`edit` 做精确字符串替换；`exec` 默认超时 2 分钟 / 最长 5 分钟，超时中止进程树，输出超 30KB 溢写至 `.shiguang-tmp/` 返回预览与相对路径引用                                                                      |
| **交互与交付**        | 根会话 + 后台 Task                      | `send_message`、`ask_user`、`report_result`                                              | 消息合并、结构化反问与终态结论回流                                                                                                                                                                                                                                                                              |
| **延迟发现入口**      | 根会话 + 后台 Task                      | `tool_search`、`tool_call`                                                               | `tool_search(query, provider?, max_results?)` 检索当前剖面允许的未挂载工具；`tool_call(name, arguments)` 执行目标工具                                                                                                                                                                                           |

> `publish_artifact` 仅生成私有版本。模型不能签发、更新或撤销公网链接；跨工具传递的交付引用必须包含 ID 和版本，见 [RFC-0008](ARTIFACTS.md)。

> **内部 RPC 隔离**：`stat`、`read_artifact_bytes` 仅由边缘大脑内部调用，**禁止**向模型声明或开放。

### 4.3 按需延迟工具（Deferred）

通过 `tool_search` 发现并由 `tool_call` 执行，不在常驻 Prompt 中占位（`tool_search` 仅返回当前执行剖面有权访问的目录）：

| 分组               | 归属剖面             | 工具名                         | 规范与关键契约                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| :----------------- | :------------------- | :----------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **设备桥与浏览器** | **仅后台 Task 独有** | `device_list`、`device_invoke` | `device_list()` 0 参数返回全部已配置设备（`deviceId`、`name`、`role`、`trust_mode`、`status`、`capabilities`）。<br>`device_invoke({ deviceId, action: "list" \| "describe" \| "call", capabilityId?, args?, timeoutMs? })` 统一调用 Companion 设备、`browser` / `handoff`、指定跨机目标与 OS 特色能力。标准能力（7 文件 + `exec`）内置精简参数约定免高频 `describe` 往返；扩展能力先 `list` / `describe` 再 `call`。回执**必须**固定标明目标设备名与 `deviceId` |
| **敏感资料库**     | 根会话 + 后台 Task   | `vault_read`、`vault_save`     | 按需读取或更新加密 [Vault](STORAGE.md) 中的证件、开票抬头与个人联系方式                                                                                                                                                                                                                                                                                                                                                                                          |
| **技能与系统配置** | 根会话 + 后台 Task   | `skill_load`、`system_config`  | 按需加载 Skill 文档；低频查询或调整 Bot 与偏好设置                                                                                                                                                                                                                                                                                                                                                                                                               |
| **外部连接器**     | 根会话 + 后台 Task   | `mcp_*`（动态注册）            | 所有已启用 MCP Server 暴露的工具统一归入延迟目录，支持按 `provider` 过滤；受限服务自动触发 `ToolPark / ApprovalSignal`                                                                                                                                                                                                                                                                                                                                           |

### 4.4 增强读取契约（`read` 与 `read_artifact` 对齐）

| 参数                     | 适用工具                | 语义                                                                                            |
| :----------------------- | :---------------------- | :---------------------------------------------------------------------------------------------- |
| `offset` / `limit`       | `read`、`read_artifact` | 按行分页读取（起始行从 1 起），避免整文件灌入上下文                                             |
| `query` + `contextLines` | `read`、`read_artifact` | 页内搜索并携带上下文行（默认 2 行）与行号，在日志或 30KB 溢写文件中直接定位片段，免额外起 Shell |
| `jsonPointer`            | `read`、`read_artifact` | RFC 6901 JSON Pointer 精准切片，读取结构化配置或大 JSON 的目标节点                              |
| `expected_sha256`        | `read_artifact`         | 核对版本哈希完整性；不匹配时**必须**显式失败                                                    |
| 多模态图像返回           | `read`                  | 目标为工作区图片文件时返回多模态图像内容供模型直接查看                                          |

### 4.5 压缩友好元数据（Compaction-aware）

1. **超限溢写**：单次输出 > 30KB 自动落盘（Home 落 `.shiguang-tmp/`，云端/MCP 落 R2 `agent/tool-results/`），仅向模型返回预览、总字节数、截断标记与可读路径引用（详见 [RFC-0001](STORAGE.md) §4.6）。
2. **`Artifact Index` 强制保留**：Compaction 摘要**必须**保留本轮涉及的 `artifact_id`、`version`、关键暂存路径、设备在线态与已作决策。
3. **可选结构化标注字段**（适用于耗时执行与 `browser` 等工具）：
   - `note`：一句话已核实事实，在会话压缩摘要中优先保留；
   - `status_label`：简短中文进度标签，供前端任务/执行进度条展示，不污染主对话正文。

### 4.6 执行剖面权限矩阵（Execution Profiles）

| 剖面                                                    | 允许的工具集                                                                                                                                                          | 硬性约束                                                                                                                                      |
| :------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| **`channel_root`（各 Channel 根会话 / Orchestrator）**  | 共有 Core + 后台任务 5 件套（`task_*`）+ 定时 5 件套（`schedule_*`）+ 轻量 Deferred（`vault_*`、`skill_load`、`system_config`、`mcp_*`）                              | **禁止**挂载任何 Home 文件/`exec` 与 `device_list / device_invoke`；长文档、多步调研与设备操作必须拆入 `task_start`                           |
| **`task`（统一后台执行者：一次性任务 & 定时 Routine）** | 共有 Core + 定时 5 件套（`schedule_*`）+ Home 在线直出 7 文件/`exec` + 全量 Deferred（含 `device_list / device_invoke`、`browser`、`vault_*`、`skill_load`、`mcp_*`） | **禁止**挂载 `task_start / task_update / task_cancel`（严格 1 层扁平）；一次性与定时触发共享同一工具面与安全审批边界，不单设 Routine 只读阉割 |
| **`dreaming`（系统离线整理）**                          | `moment_search`、`memory`（禁改 `SOUL.md`）、`list_artifacts`、`report_result`                                                                                        | **禁止**挂载任何 Machine / 设备工具、`task_*`、`schedule_*`、`vault_*` 与外部 MCP                                                             |

---

## 5. 安全门禁与副作用重放矩阵（Security & Replay Safety）

所有高危拦截统一在运行时 `beforeTool` 钩子执行，通过 `ToolPark + ApprovalSignal` 挂起休眠（零算力等待，审批卡默认有效期 48 小时）：

| 操作来源                                                                                                          | 审批策略（HITL）                                                                                                                                        | `replay` 标记规范                                                                                              |
| :---------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------- |
| `primary`（Home）`autonomous` 设备                                                                                | 默认不弹逐条审批，由操作系统账号权限兜底                                                                                                                | 仅 `ls / read / glob / grep` 允许 `replay: "safe"`；**`write / edit / delete / exec / browser` 禁止标 `safe`** |
| `companion` `confirm_high_risk` 设备                                                                              | `ls / read / glob / grep` 与常规工作区 `write / edit` 直接放行；**`delete`、高危 `exec`（由 `machine-risk.ts` 判定）与 `browser` 敏感操作必须挂起审批** | 同上，变更类**禁止**标 `safe`                                                                                  |
| 受限外部 MCP（`requireApproval = true`）                                                                          | 统一挂起审批                                                                                                                                            | 按工具语义判定，默认不自动重放副作用                                                                           |
| `vault_save`                                                                                                      | 仅在用户显式指令触发，关键变更走确认                                                                                                                    | **禁止**标 `safe`                                                                                              |
| 任务与定时变更（`task_start / task_update / task_cancel`、`schedule_create / schedule_update / schedule_remove`） | 周期 `schedule_create` 走预览确认；不弹审批卡                                                                                                           | **禁止**标 `safe`（防重复派发或重复建触发器）                                                                  |

> **重放禁令**：任何带外部副作用的调用在网络断线、RPC 超时或 DO 休眠恢复后，**禁止**由运行时静默重试；必须将明确失败状态交还模型或用户决策。

---

## 6. 备选方案与取舍（Alternatives Considered）

### 与 Today 工具清单的对照取舍

| 维度             | Today（40 工具 / 216 参数）                                                                 | 拾光                                                                                                                                | 取舍依据                                                                           |
| :--------------- | :------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------- |
| **加载策略**     | 22 常驻 + 18 延迟 + 动态 MCP                                                                | Core 常驻 + Deferred 延迟（`tool_search` / `tool_call`）                                                                            | 同构：避免动态 MCP 与低频管理能力挤爆上下文                                        |
| **记忆工具**     | 单一 `Memory(command)`                                                                      | 单一 `memory(command)`                                                                                                              | 收拢 4 个散工具，参数紧凑、乐观锁语义一致                                          |
| **主子工具分工** | 主 Agent 独有后台任务调度 + `SendFile`，子 Agent 独有 `Bash` + 文件六件套，两边共有 `Cron*` | 完全同构：根会话硬剥离 Home 文件/`exec` 与设备工具，独有 `task_*` 5 件套；后台 Task 独有执行能力且禁嵌套派发；两边共有 `schedule_*` | 避免主对话被顺手读文件/跑命令拖慢与污染；单一通用 Task Worker 兼顾一次性与定时任务 |
| **专属执行环境** | `TodayRead/Write/...` + `Bash`（仅子 Agent 直出）                                           | Home 在线时仅在后台 Task Worker 直出 7 文件原语 + 增强 `exec`                                                                       | 既保留 Home 持久工作台的高命中直出优势，又保持根会话常驻上下文极简轻快             |
| **个人协管设备** | `DeviceList` + `DeviceInvoke`                                                               | `device_list` + `device_invoke`（Deferred，仅后台 Task Worker 可见）                                                                | 异构 Companion 与扩展能力永不造成工具爆炸且不阻塞根会话                            |
| **Browser 暴露** | 顶层独立工具（单托管浏览器）                                                                | 归入 `device_invoke`（绑定到声明 `browser` 的设备）                                                                                 | 拾光支持多机浏览器（无头 VPS 或本机），统一走设备桥避免多套路由                    |
| **平台增值工具** | 4 个时间工具、`PhoneCall`、头像批次等                                                       | 不照搬，按纯单人需求克制演进                                                                                                        | 控制工具总数与长期维护成本                                                         |

---

## 7. 验收清单与参考（Acceptance Criteria & References）

### 验收清单

- [ ] 根会话（`channel_root`）不挂载 Home 文件/`exec` 与 `device_*`，独有 `task_start / task_list / task_get / task_update / task_cancel`；后台 Task（`task`）不挂载 `task_start / task_update / task_cancel`，并在 Home 在线时直出 7 文件原语 + 增强 `exec`（Home 离线或未配置时自动隐藏）。
- [ ] `memory(command)` 覆盖全部操作且乐观锁冲突拒绝并回传最新内容；旧散装 `memory_*`、`machine_*`、`set_follow_up` 与 `create_routine` 已收敛移除。
- [ ] `schedule_list / schedule_get / schedule_create / schedule_update / schedule_remove` 主子双侧可用，统一覆盖 `once` 与 `cron`，并拒绝删除系统内置节律。
- [ ] `device_list` / `device_invoke`、`vault_*`、`skill_load` 与全部动态 `mcp_*` 经 `tool_search` / `tool_call` 按剖面延迟发现与调用，且不占常驻上下文。
- [ ] `read` 与 `read_artifact` 通过行分页、`query + contextLines`、`jsonPointer`、`expected_sha256` 与图片多模态测试。
- [ ] 一次性与定时 Task 共享统一 `task` 剖面与设备信任/审批门禁；`dreaming` 剖面不挂载 Machine、任务/定时工具、Vault 与外部 MCP。
- [ ] 全部变更类工具（含 `task_start/update/cancel` 与 `schedule_create/update/remove`）不携带 `replay: "safe"`；`confirm_high_risk` 高危拦截与受限 MCP 均经 `ToolPark / ApprovalSignal` 挂起并可恢复。
- [ ] `stat` 与 `read_artifact_bytes` 不暴露在任何模型工具清单中。

### 参考来源

- [我的工具清单 · Today 原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvNUV6ZDhGMkZRcGtOTFJ4WDhBVXdJ)（2026-12-24 查阅）
- [Today 能力架构与产物管理 · 分享原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvbzdsSll6bFc2N0JzdGIyMnpBNkVp)（2026-12-24 查阅）
- [主 Agent vs 子 Agent 工具清单对比 · Today 原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvdHBhME4wTjNMYXk0bGJHVUt2VEZS)（2026-12-24 查阅）
- [Amiri 的工具使用 Case · Today 原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvSVZJajBub280b0NWSWNoSDN0cXNx)（2026-12-24 查阅）
- [RFC-0000 总体架构](../ARCHITECTURE.md) · [RFC-0001 存储域与产物](STORAGE.md) · [RFC-0003 Machine 多设备协议](MACHINE.md) · [RFC-0004 任务编排与调度](TASKS.md)
