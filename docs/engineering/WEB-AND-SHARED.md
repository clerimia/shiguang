# Web 与 Shared 专项工程规范

本文是拾光（ShiGuang）在 `apps/web` 与 `packages/shared` 两个 workspace 内的**长期专项工程规范**，承接 [通用工程规范](STANDARDS.md) §8 的 P1-02 约定，与 [AGENTS.md](../../AGENTS.md)、[GLOSSARY.md](../../GLOSSARY.md)、[DESIGN.md](../../DESIGN.md) 及 [RFC-0005（拾光）](../arch/MOMENT-STREAM.md)、[RFC-0008（交付）](../arch/ARTIFACTS.md) 配合使用。通用原则、生产代码规模预算、AI 分级权限、例外六要素与测试分层只维护在 [STANDARDS.md](STANDARDS.md)，本文不重复抄写。

> **状态与基准说明**：源码引用核对自提交 `cf86762`。文中明确区分 **现状（当前实现）** 与 **目标（迁移方向）**；涉及未获批准的交互或契约分歧（如 `HD-01`）维持现状，不借文档预授权行为变更。治理路线与阶段状态以 [GitHub Issues 治理索引](https://github.com/clerimia/shiguang/issues/51#issuecomment-8180451610) 为唯一维护位置。

---

## 1. 权威文档回链

| 你在查什么                                        | 权威出处                                               |
| ------------------------------------------------- | ------------------------------------------------------ |
| 通用原则、规模预算、AI 权限、例外六要素与测试组织 | [docs/engineering/STANDARDS.md](STANDARDS.md)          |
| 入口索引、常用命令与仓库红线                      | [AGENTS.md](../../AGENTS.md)                           |
| `Moment` / `Thread` / `Artifact` / `Bot` 等术语   | [GLOSSARY.md](../../GLOSSARY.md)                       |
| 桌面双栏 / 移动单列布局、令牌、组件与文案约束     | [DESIGN.md](../../DESIGN.md)                           |
| 拾光零污染、离线补传与精确引用契约                | [docs/arch/MOMENT-STREAM.md](../arch/MOMENT-STREAM.md) |
| 交付不可变版本与公开分享边界                      | [docs/arch/ARTIFACTS.md](../arch/ARTIFACTS.md)         |
| `Machine` 协议与独立运行约束                      | [docs/arch/MACHINE.md](../arch/MACHINE.md)             |

---

## 2. 目录组织：从简单域到复杂域

**已定原则**：按业务领域组织，目录随真实复杂度增长；应用组装、页面编排、领域公开操作、通用 UI 与基础设施各自独立归位，不预建空目录或通用基类。

### 2.1 当前实现

Web 在 `app/` 组装路由与布局，在 `features/<domain>/` 维护领域请求、页面和测试。登录、审批、任务详情与例行详情仍在 `pages/`。跨领域使用领域入口或 Chat 的 `handoff.ts`。通用 HTTP 传输位于 `lib/api.ts`。

### 2.2 简单领域示例（目标形态）

适用于规则单一、无离线队列或复杂多视图的领域（如「简报」阅读与偏好保存）：

```text
apps/web/src/
  features/briefing/
    BriefingPage.tsx        # 路由页面：组合数据查询、分段切换与「问问助手」动作
    api.ts         # 查询选项、Query Key 辅助与请求封装（按需）
    briefing-page.test.tsx       # 就近单测（迁移后随模块存放）
```

无需为了形式对称强行创建 `components/`、`hooks/`、`stores/`、`types/` 子目录。

### 2.3 复杂领域示例（目标形态）

适用于同时存在多种视图、离线持久化、复杂交互原语与跨领域引用的领域（如「拾光」Moment Stream）：

```text
apps/web/src/
  app/                      # 应用组装层：main.tsx、App.tsx、路由表、AppLayout（桌面双栏/移动单列外壳）
  features/moment-stream/
    MomentStreamPage.tsx    # 页面编排：URL/筛选状态、数据查询、弹窗开关与导航协调
    index.ts                # 领域公开操作（仅在确实需要收敛跨域入口时创建）
    components/             # 仅该领域使用的局部 UI（MomentCard、MomentDetailSheet、ThreadDrawer）
    hooks/                  # 依赖 React 生命周期/状态的局部行为（如 useMomentDraft）
    model/                  # 无 React 依赖的纯规则（筛选投影、日期分组、显示文本裁剪）
    persistence/            # IndexedDB 离线捕获队列、墓碑与 Share Target 存储
    api.ts                  # 该领域的请求封装、Query Key 与失效辅助
    *.test.ts(x)            # 领域单元测试（随迁移逐步就近放置）
  features/chat/
    ChatPage.tsx            # 主对话页面与 ChatPane 导出
    handoff.ts              # 引用草稿唯一权威模块：去重、容量、持久化、订阅与结果
  components/ui/            # @ui-sdk/react + cva 封装的通用基础组件
  primitives/               # @ui-sdk/core 自定义无样式行为原语（如 stream-selection.ts）
  infra/                    # 通用基础设施：HTTP 请求基座、业务事件共享 WSS 连接、认证会话、通知通道
```

> 说明：上文 `app/`、`features/` 与 `infra/` 为**目标目录方向**，本票不执行文件搬迁。具体拆分节奏按 [STANDARDS.md](STANDARDS.md) §3.1 与迁移工单分批推进；`components/ui/`、`primitives/` 与 `Layout.tsx` 仍须遵守 [DESIGN.md](../../DESIGN.md) 的视觉与原语约束。

### 2.4 各层职责归属

| 位置                                                     | 唯一职责                                                                                      | 不应存放                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 应用组装（`main.tsx`、`App.tsx`、`Layout.tsx`）          | 挂载 `QueryClientProvider`、路由、错误边界、双栏/单列外壳、业务事件共享 `RealtimeProvider`    | 具体业务的表单校验、引用去重、离线补传策略                   |
| 页面编排（`*Page.tsx`）                                  | 连接路由/URL 参数、领域查询、子组件回调、弹窗开关、跨领域动作衔接                             | 可独立单测的纯规则、重复的 `sessionStorage`/`IndexedDB` 读写 |
| 领域公开操作（如 `handoff.ts`、`queries.ts`）            | 向其他领域提供稳定语义的函数、Query Options 与失效辅助                                        | 未经筛选的 `export *`、页面组件内部状态                      |
| 通用 UI 与原语（`components/ui/`、`primitives/`）        | 无业务语义的交互与样式封装（基于 `@ui-sdk/react` / `@ui-sdk/core`）                           | 对特定领域 API 或路由的直接依赖                              |
| 基础设施（`api.ts`、`realtime.tsx`、`notifications.ts`） | 请求传输、业务事件 WSS 建链与重连（设备画面等二进制实时流走独立连接）、鉴权回调、系统通知分发 | 特定业务领域的筛选规则或展示文案拼接                         |

---

## 3. 页面、组件、Hook 与纯规则的划分

### 3.1 四层正反例

| 层级                         | 正例（当前代码可查）                                                                                                                                                                                                                                                                                                  | 反例（禁止）                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Page（页面编排）**         | [MomentStreamPage.tsx](../../apps/web/src/features/moment-stream/MomentStreamPage.tsx) 协调筛选、路由 `:threadId`/`:momentId`、离线投影、Sheet/Drawer 开关与多选引用动作；[ArtifactDetailPage.tsx](../../apps/web/src/features/artifacts/ArtifactDetailPage.tsx) 读取 `?v=` 并装配版本预览与操作栏                    | 在页面里手写 IndexedDB 事务升级或重复拼接 `sessionStorage` 去重键                                          |
| **Component（局部交互）**    | [MomentCard.tsx](../../apps/web/src/features/moment-stream/components/MomentCard.tsx) 只通过 props 接收 `entry` 与回调（`onHandoff`、`onTogglePin`、`onTagClick`），不直接调用 `handoff.ts` 或路由跳转                                                                                                                | 在通用卡片或 `components/ui/` 中直接导入 `api.sendChat`、写入 `shiguang:pending-handoff` 或调用 `navigate` |
| **Hook（React 行为）**       | [useMomentDraft.ts](../../apps/web/src/features/moment-stream/components/useMomentDraft.ts) 管理草稿标签/链接/录音 UI 状态与上传态；[use-artifact-source.ts](../../apps/web/src/components/use-artifact-source.ts)（**仅已定义、当前无页面接入**）封装按路由 `history.key` 保留内存草稿与滚动位置的辅助 Hook          | 把 800 行页面的全部查询、弹窗状态与 JSX 回调原封不动搬进一个 `useMomentStreamPage` 巨型 Hook               |
| **纯业务规则（脱离 React）** | [stream-helpers.ts](../../apps/web/src/lib/stream-helpers.ts)（`normalizeTagName`、`groupByHappenedDay`、`formatMomentDisplay`、`formatShareText`）、[chat-timeline.ts](../../apps/web/src/features/chat/chat-timeline.ts)、[queries.ts](../../apps/web/src/features/artifacts/queries.ts) 中的 `readArtifactVersion` | 把日期分组、标签规范化、引用去重或 URL 版本校验写进 `useEffect` / 组件内闭包，导致只能挂载完整页面测试     |

### 3.2 哪些逻辑必须脱离 React

满足任一条件即抽为纯 TS 函数或无 React 依赖的模块：

1. **输入输出确定、可脱离 DOM 断言**：如 `handoffItemKey`、`artifactRefsFromHandoff`、`readArtifactVersion`、`groupByHappenedDay`、`entryPreviewText`。
2. **涉及跨页面不变式或数据一致性**：如引用去重、容量上限校验、旧离线队列兼容性规范化（`normalizeLegacyPendingMoment`）、附件降级拒绝（`blocked_media`）。
3. **跨运行时复用或样本对拍**：如通知分类（`packages/shared/src/notifications.ts`）、共享 Zod Schema。

### 3.3 何时允许局部相似实现

遵循 [STANDARDS.md](STANDARDS.md) §3.3：**允许变化原因不同的相似代码并存，但同一业务规则必须有唯一归属。**

- **允许并存**：`MomentCard` 与 `ArtifactsPage` 都有列表筛选胶囊和标题截断，但两者筛选维度、排版语义与演进节奏不同，各自保持局部实现更易读。
- **允许并存（受控镜像）**：`apps/machine/src/protocol.ts` 为零依赖独立运行镜像 `packages/shared/src/machine.ts`，通过共享样本对拍验证一致（见 §7.3）。
- **必须收敛**：Moment、Thread、Artifact 三入口的引用去重、容量上限与持久化规则是**同一业务规则**，必须收敛到 Chat 的 `handoff.ts`，禁止各页面分别写一份 `.slice(0, 20)` 或漏检线索上限。

---

## 4. 前端状态权威来源

本项目不引入 Redux/Zustand 等额外全局状态框架；每类状态有且只有一个权威来源：

| 状态类别                         | 唯一权威来源                                     | 当前代表实现                                                                                                                                                            | 关键约束                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **服务端数据**                   | TanStack Query（`QueryClient`）                  | [main.tsx](../../apps/web/src/main.tsx) 创建实例，Key 集中登记在 [query-keys.ts](../../apps/web/src/lib/query-keys.ts)                                                  | 禁止把后端列表再拷贝一份到 React Context 或 `useState` 长期双写；刷新/重连以 Query 失效为准                                                                                                  |
| **局部交互状态**                 | React `useState` / `useReducer` / `useRef`       | 弹窗开关、表单输入、当前多选 `selectedIds`、列表展开态、乐观消息临时项                                                                                                  | 仅存活于所属组件/页面生命周期；离开即丢弃或按明确契约持久化                                                                                                                                  |
| **可定位状态**                   | URL（路径参数与查询串）                          | `/stream/threads/:threadId`、`/stream/moments/:momentId`、`/artifacts/:id?v=:version`、`/briefing?period=`、`/settings?section=`、`/memories`                           | 支持刷新、复制链接与浏览器前进/后退直达；`readArtifactVersion` 严格拒绝非法或重复 `?v=`                                                                                                      |
| **引用草稿与预填文案**           | Chat 持久化模块                                  | [handoff.ts](../../apps/web/src/features/chat/handoff.ts)（`sessionStorage["shiguang:pending-handoff"]`、`sessionStorage["shiguang:chat-draft"]` 一次性预填）           | 仅由 Chat 模块读写和通知订阅者；退出登录或 `401` 时由 `main.tsx` 调用 `clearPendingHandoff()`；`chat-draft` 仅作一次性预填消费（`emitChatDraft` / `consumeChatDraft`），不替代常规输入持久化 |
| **拾光离线队列与分享暂存**       | Moment Stream 持久化模块                         | [moment-stream-store.ts](../../apps/web/src/lib/moment-stream-store.ts)（IndexedDB `shiguang_pending_moments`、`shiguang_share_target` 及 `shiguang_preserved_drafts`） | 保留 `client_event_id` 与原 `happened_at`；带非链接附件的旧记录标记 `blocked_media`，禁止降级为纯文本                                                                                        |
| **历史条目作用域草稿（待接入）** | 绑定路由 `history.key` 的 Query 缓存（目标设计） | [use-artifact-source.ts](../../apps/web/src/components/use-artifact-source.ts)（`["artifact-source", pathname, key]`）                                                  | **现状仅定义 Hook，无页面消费且无测试证据**；设计意图为仅保留内存态筛选草稿与滚动位置，不污染公开 URL 或 `history.state`                                                                     |

---

## 5. WSS 连接边界：业务事件共享连接与独立设备画面连接

### 5.1 两类 WebSocket 连接的职责与生命周期（现状 `cf86762`）

**规范边界**：全应用并非只有一条物理 WebSocket。规则限定为——**所有业务事件/状态失效/消息/审批通知必须复用唯一的业务事件共享 WSS（`RealtimeProvider`）**，禁止业务页面私自新建第二个 `/ws` 业务事件连接；按需打开的二进制媒体/控制流（当前仅 Machine 实时画面）使用独立的会话级 WSS，随面板打开创建、关闭销毁。

| 连接类型                    | 路径与创建入口                                                                                                                                                                                                                                  | 挂载与生命周期                                                                                                                                                                                                                                                                                                                                | 载荷与重连策略                                                                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **业务事件共享 WSS**        | `/ws`；[realtime.tsx](../../apps/web/src/lib/realtime.tsx)（`RealtimeProvider`）                                                                                                                                                                | 由 [Layout.tsx](../../apps/web/src/app/Layout.tsx) 在登录态外壳根部挂载，应用级唯一共享                                                                                                                                                                                                                                                       | JSON 文本帧，经 `wsFrameSchema.safeParse` 校验；指数退避重连（上限 `15_000ms`）；`4001`/`4003` 停重试并失效 `bootstrap`                                                                |
| **设备画面 / 接管独立 WSS** | `/api/settings/capabilities/machines/:id/view`；[api.ts](../../apps/web/src/features/machines/api.ts)（`machinesApi.machineView`），由 [machine-view-session.ts](../../apps/web/src/lib/machine-view-session.ts)（`useMachineViewSession`）管理 | 仅在 [MachineViewDialog.tsx](../../apps/web/src/components/MachineViewDialog.tsx) 打开时建链（宿主：[MachinesCard.tsx](../../apps/web/src/features/settings/MachinesCard.tsx)、[BrowserHandoffView.tsx](../../apps/web/src/components/BrowserHandoffView.tsx)）；StrictMode 下经 `registry.wait(id)` 让步后再连，卸载时 `registry.disconnect` | `binaryType = "arraybuffer"` 接收 JPEG 二进制帧（`URL.createObjectURL` 并在换帧/销毁时回收）；控制模式经 Socket 发送校验后的输入 JSON；`onclose`/`onerror` 直接置 `closed`，不自动重连 |

业务事件共享 WSS 的基础设施与领域分工如下：

| 责任项                               | 归属                                 | 当前实现                                                                                                                    | 说明                                                                                                                                                                             |
| ------------------------------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **连接建立、心跳、退避重连、关闭码** | 基础设施                             | [realtime.tsx](../../apps/web/src/lib/realtime.tsx)（`RealtimeProvider`）                                                   | 使用 `wsFrameSchema.safeParse` 校验帧；指数退避上限 `15_000ms`；关闭码 `4001`/`4003` 触发 `bootstrap` 失效且停止重试                                                             |
| **重连后全量对齐**                   | 基础设施                             | [realtime.tsx](../../apps/web/src/lib/realtime.tsx)                                                                         | 仅当 `wasOnline === true`（断线恢复）时执行 `queryClient.invalidateQueries()`，避免首屏重复请求                                                                                  |
| **实时事件路由**                     | 基础设施分发 → 领域失效辅助          | [ws-frame-router.ts](../../apps/web/src/lib/ws-frame-router.ts)（`routeWsFrame`）                                           | 按帧类型调用领域失效函数（如 `invalidateStreamQueries`、`invalidateArtifactQueries`、`invalidateMachineQueries`）或就地去重追加聊天消息                                          |
| **请求定义**                         | 基础设施传输 + 领域封装              | 通用传输在 [api.ts](../../apps/web/src/lib/api.ts)；专项域如 [queries.ts](../../apps/web/src/features/artifacts/queries.ts) | 新增业务请求随迁移优先收拢到领域 API 模块，复用 `api.ts` 的 `request` 与错误映射                                                                                                 |
| **Query Key 与失效策略**             | 各领域（当前集中在 `query-keys.ts`） | [query-keys.ts](../../apps/web/src/lib/query-keys.ts)                                                                       | 统一维护 Key 工厂；**关键不变量**：`invalidateArtifactQueries` 对 `queryKeys.artifact(id)` 使用 `exact: true`，确保不可变历史版本 `["artifact", id, "version", n]` 不被误刷新    |
| **乐观更新与失败回滚**               | 发起变更的领域/页面                  | [ChatPage.tsx](../../apps/web/src/features/chat/ChatPage.tsx) `send` mutation                                               | `onMutate` 追加临时 `optimistic` 项 → `onSuccess` 清空输入与引用并失效 `chat`/`stream` 后移除临时项 → `onError` 移除临时项、恢复 `text` 并弹错误 Toast（引用草稿因未清理而保留） |
| **实时消息就地合并去重**             | 聊天域 / 帧路由                      | [ws-frame-router.ts](../../apps/web/src/lib/ws-frame-router.ts)                                                             | `outbox.message`、`message.created`、`approval.created`（仅 `message.notified`）与 `user_message.created` 按 `id` 去重追加到 `queryKeys.chat`                                    |
| **通知触发判定**                     | Shared 规则 + 基础设施分发           | `notificationCategory`（`packages/shared/src/notifications.ts`）+ `realtime.tsx`                                            | 每次通知前即时拉取 `queryKeys.push`（`staleTime: 0`）读取最新偏好；`briefing.updated` 仅在 `frame.notify` 为真时通知，但无论是否通知都会失效 `briefings`                         |

### 5.2 目标演进方向

当前 `ws-frame-router.ts` 已将路由逻辑从 `realtime.tsx` 剥离为纯函数，便于在 [ws-frame-router.test.ts](../../apps/web/src/test/ws-frame-router.test.ts) 中无 Socket 单测。后续按领域迁移时：

- `realtime.tsx` 保持极薄（仅连接、重连、`wasOnline` 失效、帧解析与调用分发器）。
- 每个业务领域导出自己的 `queryKeys`、`invalidate*` 与帧处理辅助，避免新增帧类型时无限制膨胀单个 `switch`。
- 明确“未联网/乐观更新失败”与“已接受重试”的区别：任何回滚不得丢失用户未发送的正文或引用草稿。

---

## 6. 完整引用旅程：拾光 → Chat → 移除 → 返回

本节完整贯通：**「拾光选择一刻 → 带入 Chat → 移除引用 → 返回拾光」**，并对照线索（Thread）与交付指定版本（Artifact）三种引用来源。

### 6.1 三种引用来源对照

| 引用来源                     | `kind`       | 唯一去重键（`handoffItemKey`） | 发送契约字段（[contracts.ts](../../packages/shared/src/contracts.ts)） | 后端上限  | 核心不变量                                                                                     |
| ---------------------------- | ------------ | ------------------------------ | ---------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------- |
| **一刻（Moment）**           | `"moment"`   | `moment:${id}`                 | `handoff_moment_ids`                                                   | `≤20`     | 不触发原记录修改，不打「已移交」标签，不自动发送                                               |
| **线索（Thread）**           | `"thread"`   | `thread:${id}`                 | `handoff_thread_ids`                                                   | **`≤10`** | 同上；注意前端目前**未**对线索单独做 `≤10` 校验（见 §6.3）                                     |
| **交付指定版本（Artifact）** | `"artifact"` | `artifact:${id}:${version}`    | `artifact_refs`（`{ artifact_id, version }`）                          | `≤20`     | 必须携带正整数 `version`（`isHandoffItem` 拒绝缺省版本），引用与预览锁定历史版本，不随新版漂移 |

### 6.2 端到端职责链（现状 `9230f9a`）

| 步骤                             | 责任角色                  | 当前代码入口                                                                                                                                                                                                                                                                | 实际行为与不变量                                                                                                                                                                       |
| -------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 来源领域明确选择**          | Moment Stream / Artifacts | [MomentStreamPage.tsx](../../apps/web/src/features/moment-stream/MomentStreamPage.tsx)（单条卡片 `onHandoff`、详情页、多选底栏、`ThreadDrawer` `onHandoffThread`）；[ArtifactDetailPage.tsx](../../apps/web/src/features/artifacts/ArtifactDetailPage.tsx)（`quoteToChat`） | 来源只负责组装明确的 `PendingHandoffItem`（含 `kind`、`id`、`preview` 与交付所需的 `version`），**不**自动发送消息、**不**写回原记录                                                   |
| **2. Chat 统一去重、容量与存取** | Chat 引用草稿模块         | [handoff.ts](../../apps/web/src/features/chat/handoff.ts)（`readPendingHandoff`、`mergePendingHandoff`、`writePendingHandoff`、`clearPendingHandoff`、`subscribePendingHandoff`、`artifactRefsFromHandoff`）                                                                | 共享 `sessionStorage["shiguang:pending-handoff"]`；按 `handoffItemKey` 去重；总上限 `MAX_ITEMS = 20`；每次写入/清空调用 `notifyHandoff()` 通知订阅者                                   |
| **3. 布局层协调导航与聚焦**      | 布局契约 + 页面调用       | [shell-actions.ts](../../apps/web/src/lib/shell-actions.ts)（`DESKTOP_MEDIA_QUERY = "(min-width: 960px)"`）；[ChatPage.tsx](../../apps/web/src/features/chat/ChatPage.tsx) `syncHandoff`                                                                                    | 桌面 `≥960px`：左栏 Chat 常驻，通过订阅更新胶囊并 `requestAnimationFrame(() => inputRef.current?.focus())`，右侧停留在原视图；移动 `<960px`：入队后 `navigate("/chat")` 切换单列对话页 |
| **4. Chat 移除引用**             | Chat 页面                 | [ChatPage.tsx](../../apps/web/src/features/chat/ChatPage.tsx)（`removeHandoffItem`、`removeHandoff`）                                                                                                                                                                       | 单项移除过滤 `handoffItemKey` 后写回（删空则 `clearPendingHandoff()`）；>1 项时展示「清空」；操作后重新聚焦输入框；不修改原 Moment/Thread/Artifact                                     |
| **5. 返回拾光**                  | 布局导航 / 路由           | 桌面端右栏本就在拾光；移动端经底部胶囊导航切回 `/stream`                                                                                                                                                                                                                    | 拾光原记录内容、`happened_at` 与归属均未改动；待发送引用草稿仅影响 `sessionStorage`，不影响服务端拾光数据                                                                              |

### 6.3 现有满额差异登记（`DIFF-HANDOFF-20` · 待维护者按 `HD-01` 决定）

> **重要**：本票**不修改**任何容量、提示、聚焦或导航行为。以下差异仅如实记录现状 `9230f9a` 以便维护者定位。

当前 `mergePendingHandoff(current, next)` 直接返回去重并 `.slice(0, 20)` 截断后的数组，**未返回**“实际加入 / 重复跳过 / 超额拒绝 / 失败原因”的结果对象，导致三入口在满 20 项时表现不一致：

- **Moment / Thread 入口**（[MomentStreamPage.tsx](../../apps/web/src/features/moment-stream/MomentStreamPage.tsx) `queueHandoff`）：不检查是否真正入队 → 静默截断超额项、无错误提示、仍执行 `setSelectedIds([])` 清空多选、详情弹窗 `MomentDetailSheet` 在 `onHandoff(entry)` 后仍直接 `onClose()`、移动端仍执行 `navigate("/chat")`。
- **Artifact 入口**（[ArtifactDetailPage.tsx](../../apps/web/src/features/artifacts/ArtifactDetailPage.tsx) `quoteToChat`）：在 `writePendingHandoff` 前自检新项是否出现在 `merged` 中；若未入队则弹 `toast("引用已满，请先移除部分引用", "error")`，不写入、不跳 `/chat`、停留在原版本页。
- **线索 10 条上限缺口**：服务端 [contracts.ts](../../packages/shared/src/contracts.ts) `chatSendSchema` 限制 `handoff_thread_ids.max(10)`，但前端 `handoff.ts` 仅限制总项 `MAX_ITEMS = 20`，未提前拦截第 11 条线索。
- **目标方向（需待 `HD-01` 确认后再落地）**：由 Chat 引用模块统一判定总容量 `20` 与线索 `10` 上限，并返回结构化结果（如 `{ next, added, duplicates, rejected, reason }`）；由该模块统一存取与通知，来源页仅根据结果决定是否提示、保留多选、关窗或导航。是否整批拒绝、重复项提示及拒绝时是否保留焦点均由维护者在 `HD-01` 拍板。

### 6.4 维护者实操：新增一种引用来源要改什么

假设未来要新增第四种引用来源（例如 `briefing` 或 `diary`），按下列清单即可完成修改，无需拼接隐含知识：

- **可直接复用**：
  - Chat 的 `handoff.ts` 订阅通知、`sessionStorage` 读写、`clearPendingHandoff`、登出/401 自动清理机制；
  - `ChatPage.tsx` 的胶囊列表布局、单项移除/清空与聚焦恢复逻辑（仅补一条展示标签分支）；
  - `DESKTOP_MEDIA_QUERY` 与桌面双栏 / 移动单列切换语义。
- **必须修改的模块**：
  1. `packages/shared/src/contracts.ts`：扩展 `chatSendSchema` 字段与上限（遵循契约先行）；
  2. `apps/web/src/features/chat/handoff.ts`：扩展 `HandoffItemKind`、`PendingHandoffItem`、`isHandoffItem`、`normalizeItem`、`handoffItemKey` 与容量判定；
  3. `apps/web/src/features/chat/ChatPage.tsx`：`submit` 中抽取新字段、`onMutate` 乐观文案、胶囊 `label` 分支；
  4. **新来源页面**：仅组装明确选择项并调用 Chat 公开的入队能力，根据返回结果决定提示与移动端跳转；
  5. 后端（不在本文展开）：`UserHub` / Chat 发送解析与幂等保护。
- **必须补充/回归的验证入口**：
  - [handoff.test.ts](../../apps/web/src/features/chat/handoff.test.ts)（解析、去重键、上限、订阅通知）
  - [chat-references.test.tsx](../../apps/web/src/features/chat/chat-references.test.tsx)（胶囊渲染、发送载荷、版本/ID 锁定）
  - 新来源页面单测与桌面/移动双端导航走查。

---

## 7. 单一 `packages/shared` Workspace 规范

### 7.1 共享准入与导出边界

维持**单一** `@shiguang/shared` workspace，不拆出多个小包。准入条件遵循 [STANDARDS.md](STANDARDS.md) §3.3：**稳定语义 + 真实跨端/跨包使用场景**。

- **现状**：[packages/shared/package.json](../../packages/shared/package.json) 仅导出 `"." → "./src/index.ts"`，该入口用 `export *` 重导出 `contracts`、`machine`、`notifications`、`utils`、`profile`；[contracts.ts](../../packages/shared/src/contracts.ts) 约 2236 行承载全业务契约。
- **目标（领域公开子路径）**：在 `package.json` 的 `exports` 中按领域新增显式公开子路径（如 `./moments`、`./chat`、`./artifacts`、`./machine`、`./notifications`），**禁止**消费者绕过 `exports` 深路径导入 `packages/shared/src/...`；每个子路径只导出该领域稳定契约与类型，避免无选择 `export *`。
- **仅前端或仅后端使用的类型/工具**：不进入 `packages/shared`，就近放在 `apps/web` 或 `apps/api` 所属领域。

### 7.2 Zod 契约先行、类型导出与逐步迁移

1. **Zod 契约先行**：新增或修改 API / WS / 引用载荷时，先更新 `packages/shared` 中的 Zod Schema（如 `chatSendSchema`、`artifactRefSchema`、`wsFrameSchema`），再由 `z.infer<typeof ...>` 导出 TS 类型；禁止前后端手写两套可能漂移的请求接口。
2. **明确区分运行时导出与纯类型导出**：跨包仅需类型时优先使用 `import type`（便于后续依赖检查区分运行时边与类型边）。
3. **三步渐进迁移（先扩展 → 分批迁移 → 最后收回）**：
   - 新增领域子路径时保留根入口 `.` 兼容；
   - 按 `apps/web`、`apps/api` 与测试分批切换导入路径；
   - 经验证旧入口**零引用**且无外部兼容承诺后，再收回多余导出。

### 7.3 Machine 独立运行与协议样本对拍

`apps/machine`（个人 Linux VPS 守护进程）**不依赖** `@shiguang/shared` 运行时依赖（检查 [apps/machine/package.json](../../apps/machine/package.json) 无 `dependencies`），可脱离 monorepo 独立构建与打包。

- **零依赖镜像**：[apps/machine/src/protocol.ts](../../apps/machine/src/protocol.ts) 声明为 `packages/shared/src/machine.ts` 的零依赖镜像（TS 侧）。
- **跨运行时一致性门禁**：TypeScript（`machine.ts` / `protocol.ts`）与 Go 实现（`apps/machine/go/`）通过同一组共享协议样本对拍（如 [apps/machine/go/testdata/protocol_p1.json](../../apps/machine/go/testdata/protocol_p1.json)）。
- **当前测试债提醒**：[apps/machine/test/protocol-p1.test.ts](../../apps/machine/test/protocol-p1.test.ts) 目前以相对路径直接导入 `../../../packages/shared/src/machine.js`；待 `packages/shared` 公开 `./machine` 子路径后，测试应改用公开入口（归属 P7-01，见 [执行清单](https://github.com/clerimia/shiguang/issues/56#issuecomment-8180397547)）。

---

## 8. 合法与非法依赖样例（供 P2-03 检查规则使用）

以下样例同时涵盖**运行时依赖**与**类型依赖**，供 P2-03 编写自动化依赖边界检查及人工评审参照：

| #   | 调用方                                                         | 目标                                                                   | 依赖类型     | 判定                         | 判断依据                                                                                                       | 建议改法                                                                                        |
| --- | -------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1   | `apps/web/src/features/moment-stream/MomentStreamPage.tsx`     | `apps/web/src/features/chat/handoff.ts`                                | 运行时       | **合法**                     | 来源页单向调用 Chat 公开的引用草稿操作（Q16）                                                                  | —                                                                                               |
| 2   | `apps/web/src/features/moment-stream/MomentStreamPage.tsx`     | `apps/web/src/lib/stream-helpers.ts`                                   | 运行时       | **合法**                     | 页面调用同域无 React 纯规则模块（Q13）                                                                         | —                                                                                               |
| 3   | `apps/web/src/lib/ws-frame-router.ts`                          | `apps/web/src/lib/query-keys.ts`                                       | 运行时       | **合法**                     | 帧分发器调用领域导出的失效辅助，不触碰页面组件                                                                 | —                                                                                               |
| 4   | `apps/web/src/app/Layout.tsx`                                  | `@/features/chat`、`@/features/moment-stream`                          | 运行时       | **合法（应用组装例外）**     | `Layout` 承担桌面双栏/移动单列外壳组装，需直接渲染主对话与默认右栏（STR-04 需在 P2-03 显式区分装配与普通越层） | 保持外壳层单一；迁移至 `app/` 后显式登记为装配层入口                                            |
| 5   | `apps/web/src/features/chat/ChatPage.tsx`                      | `@shiguang/shared`（公开入口/未来 `./chat`）                           | 类型/运行时  | **合法**                     | 消费 Shared 公开出口                                                                                           | 未来子路径落地后优先使用领域子路径                                                              |
| 6   | `apps/web/src/features/settings/machine-onboarding-session.ts` | `apps/web/src/lib/machine-commands.ts`                                 | 运行时       | **合法**                     | 会话层与设置页共用命令模块，已消除对页面目录的反向依赖                                                         | 保持命令生成逻辑独立于页面                                                                      |
| 7   | `apps/web/src/components/ui/button.tsx`                        | `apps/web/src/pages/*` 或 `apps/web/src/features/chat/handoff.ts`      | 运行时       | **非法**                     | 通用 UI 基础组件不得绑定业务领域或路由状态                                                                     | 通过 props/回调由业务组件传入行为                                                               |
| 8   | `apps/web/src/features/chat/handoff.ts`                        | `apps/web/src/features/moment-stream/MomentStreamPage.tsx`             | 运行时       | **非法**                     | Chat 引用核心模块反向依赖来源页面，造成双向环                                                                  | 保持单向：来源页构造 `PendingHandoffItem` 调用 `handoff.ts`                                     |
| 9   | `apps/web/src/lib/stream-helpers.ts`                           | `react` / `react-router-dom`                                           | 运行时       | **非法**                     | 纯规则模块混入 React 生命周期或路由依赖，丧失脱离 DOM 单测能力                                                 | 将纯计算保留在 `stream-helpers.ts`，React 编排留在 Hook/页面                                    |
| 10  | `apps/web/src/**` 或 `apps/api/src/**`                         | `packages/shared/src/contracts.ts`（跨包深路径）                       | 类型或运行时 | **非法（私有路径导入）**     | 绕过 `@shiguang/shared` 的 `package.json` `exports` 边界                                                       | 改为从 `@shiguang/shared`（或后续领域子路径）公开入口导入                                       |
| 11  | `apps/machine/src/**`                                          | `@shiguang/shared`                                                     | 运行时       | **非法**                     | 破坏 Machine 独立零依赖运行要求                                                                                | 维持 `apps/machine/src/protocol.ts` 镜像，并通过共享协议样本对拍                                |
| 12  | `apps/machine/test/protocol-p1.test.ts`                        | `../../../packages/shared/src/machine.js`                              | 测试运行时   | **非法（存量，P7-01 收口）** | 测试跨包相对路径直引 Shared 源码而非公开出口                                                                   | 待 `./machine` 子路径建立后改为从 `@shiguang/shared/machine` 导入（当前暂存登记，不在本票修改） |
| 13  | 任意两个业务模块 `A` ↔ `B`                                     | 互为运行时导入                                                         | 运行时       | **非法**                     | 形成运行时循环依赖（Q5）                                                                                       | 抽取共享契约/类型至下层或由上层页面/应用组装协调双向流程                                        |
| 14  | `apps/web/src/lib/machine-view-session.ts`                     | `apps/web/src/features/machines/index.ts`（`machinesApi.machineView`） | 运行时       | **合法（独立会话级 WSS）**   | 设备画面/接管属于按需打开的二进制媒体与控制流，不在业务事件共享 `/ws` 内复用                                   | 保持连接生命周期收敛在 `useMachineViewSession`，由弹窗打开/关闭管理销毁                         |
| 15  | 任意业务页面或组件（如 `pages/*`、`components/*`）             | 直接执行 `new WebSocket(".../ws")`                                     | 运行时       | **非法**                     | 绕过 `RealtimeProvider` 另建业务事件连接，破坏统一鉴权失效、重连与帧分发                                       | 通过 TanStack Query 订阅失效结果，新增帧类型统一经 `ws-frame-router.ts` 分发                    |

> `apps/web` 与 `apps/api` 之间也不得互相直接导入源码；跨端共享内容必须满足 §7.1 准入并经 `@shiguang/shared` 公开。

---

## 9. 桌面双栏与移动单列的切换、焦点、返回与测试入口

### 9.1 布局与交互对照（`DESIGN.md` §4 & 现状代码）

| 维度                              | 桌面双栏（`≥960px`）                                                                                                                                                                                                       | 移动单列（`<960px`）                                                                                                                                                                                                                                                                                                                                            | 源码位置                                                                                                                                                                                                                                      |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **容器与导航**                    | `@ui-sdk/react/resizable` 左栏永久 `ChatPane` + 右栏 `简报 / 拾光 / 交付 / 记忆` 悬浮胶囊 4-Tab（`/chat` 时右栏默认 `MomentStreamPage`，支持收起右栏）                                                                     | 单列 `<main>` + 底部 4-Tab 悬浮胶囊（`聊天 / 简报 / 拾光 / 记忆`）；交付由顶栏图标或对话卡片进入；设置页隐藏底栏                                                                                                                                                                                                                                                | [Layout.tsx](../../apps/web/src/app/Layout.tsx)                                                                                                                                                                                               |
| **从来源带入 Chat**               | 不跳转路由；`handoff.ts` 通知左栏 `ChatPage` 更新引用胶囊并 `requestAnimationFrame(() => inputRef.current?.focus())`                                                                                                       | 入队后调用 `navigate("/chat")` 切换至单列对话页；`ChatPage` 挂载时读取 `readPendingHandoff()`                                                                                                                                                                                                                                                                   | [MomentStreamPage.tsx](../../apps/web/src/features/moment-stream/MomentStreamPage.tsx)、[ArtifactDetailPage.tsx](../../apps/web/src/features/artifacts/ArtifactDetailPage.tsx)、[ChatPage.tsx](../../apps/web/src/features/chat/ChatPage.tsx) |
| **移除引用与焦点**                | 单项移除 `removeHandoffItem` 或「清空」`removeHandoff` 后均调用 `requestAnimationFrame(() => inputRef.current?.focus())`                                                                                                   | 与桌面一致，移除后焦点回到输入框                                                                                                                                                                                                                                                                                                                                | [ChatPage.tsx](../../apps/web/src/features/chat/ChatPage.tsx)                                                                                                                                                                                 |
| **返回原来源**                    | 右栏始终停留在拾光或交付原视图（若右栏被收起，可从左栏按钮展开）                                                                                                                                                           | 通过底部胶囊导航切回 `/stream`；经 [ArtifactLink.tsx](../../apps/web/src/components/ArtifactLink.tsx) 进入 `ArtifactDetailPage` 时带 `location.state?.fromArtifactSource`，返回执行 `navigate(-1)`，否则 `navigate("/artifacts", { replace: true })`                                                                                                            | [Layout.tsx](../../apps/web/src/app/Layout.tsx)、[ArtifactLink.tsx](../../apps/web/src/components/ArtifactLink.tsx)、[ArtifactDetailPage.tsx](../../apps/web/src/features/artifacts/ArtifactDetailPage.tsx)                                   |
| **状态保留（已实现）**            | 桌面左栏未发送正文保存在 `Layout.tsx` 持有的 `chatDraft` ref，切换右栏 Tab 不清空左栏；引用草稿在 `sessionStorage["shiguang:pending-handoff"]` 保留；`Resizable` 分界线比例由 `autoSaveId="shiguang-desktop-shell"` 持久化 | 引用草稿由 `sessionStorage["shiguang:pending-handoff"]` 跨路由保留；`shiguang:chat-draft`（`emitChatDraft`/`consumeChatDraft`）仅作一次性预填消费；未见常规跨路由持续保存普通正文草稿机制（`preserveUnsentDrafts` 仅用于 SW 更新/卸载快照）。**验证范围**：`handoff.test.ts` 与 `artifact-versions.test.tsx` 覆盖引用写入与读取；分界线比例持久化无独立单测证据 | [Layout.tsx](../../apps/web/src/app/Layout.tsx)、[handoff.ts](../../apps/web/src/features/chat/handoff.ts)、[App.tsx](../../apps/web/src/app/App.tsx)                                                                                         |
| **状态保留（待接入 / 目标设计）** | —（桌面右栏未卸载时天然保留当前视图内存态）                                                                                                                                                                                | **来源页草稿与滚动位置恢复尚未接入**：[use-artifact-source.ts](../../apps/web/src/components/use-artifact-source.ts) 仅完成 Hook 定义，目前全仓库**无页面消费**；现有 `artifact-versions.test.tsx` **未验证**返回来源页后的草稿或滚动位置恢复（缺接入与测试证据）                                                                                               | [use-artifact-source.ts](../../apps/web/src/components/use-artifact-source.ts)                                                                                                                                                                |
| **Portal 安全**                   | `Dialog`、`Drawer`、`Popover`、`Select` 默认 Portal 至 `document.body`，避免桌面 `<Resizable>` 分界线抢占点击                                                                                                              | 同上，避免被容器 `overflow-hidden` 裁切                                                                                                                                                                                                                                                                                                                         | [DESIGN.md](../../DESIGN.md) §5–6                                                                                                                                                                                                             |

### 9.2 对应测试与走查入口

- **前端单测（`pnpm test:web`）**：
  - [handoff.test.ts](../../apps/web/src/features/chat/handoff.test.ts)：`moment` / `thread` / `artifact` 存储、按 `kind:id(:version)` 去重、缺版本交付拒读、订阅通知。
  - [moment-stream.test.tsx](../../apps/web/src/test/moment-stream.test.tsx)：离线队列按 `happened_at` 补传、单条直达、线索抽屉正序、无损带入 Chat。
  - [pwa-offline.test.tsx](../../apps/web/src/test/pwa-offline.test.tsx)：旧队列兼容性、拒绝非链接附件降级、并发删除不复活。
  - [chat-references.test.tsx](../../apps/web/src/features/chat/chat-references.test.tsx)：交付卡片与引用载荷锁定精确版本。
  - [artifacts.test.tsx](../../apps/web/src/features/artifacts/artifacts.test.tsx)：CSV 预览与「引用进对话」不自动发送、版本切换。
  - [artifact-versions.test.tsx](../../apps/web/src/features/artifacts/artifact-versions.test.tsx)：`?v=` URL 校验、引用写入锁定版本、源码转义、`TaskDetailPage` 不同版本标题与 `ArtifactDetailPage` 固定版本下载链接（**不**覆盖返回来源页后的草稿或滚动位置恢复）。
  - [ws-frame-router.test.ts](../../apps/web/src/test/ws-frame-router.test.ts)：`exact: true` 不误刷历史版本、消息去重、各域失效路由。
  - [stream-selection.test.tsx](../../apps/web/src/test/stream-selection.test.tsx)：`@ui-sdk/core` 多选与范围选择原语。
- **跨包协议对拍测试**：
  - [protocol-p1.test.ts](../../apps/machine/test/protocol-p1.test.ts)（样本 [protocol_p1.json](../../apps/machine/go/testdata/protocol_p1.json)）。
- **浏览器 E2E**：
  - [core-flows.spec.ts](../../e2e/core-flows.spec.ts)：核心登录、静默记一刻与零额外推理。
  - [pwa-offline.spec.ts](../../e2e/pwa-offline.spec.ts)：离线入队、拒绝降级附件与重连单次同步。
- **三档视口人工走查**：按 [DESIGN.md](../../DESIGN.md) 与 [STANDARDS.md](STANDARDS.md) §7.4，在 `1440×900`、`960×768`、`375×812` 走查双栏/单列切换、返回路径、聚焦与横向溢出。
