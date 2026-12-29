# 02 · Moment Stream、Chat 引用与 Artifact 业务链路审计

> **关联工单**：`clerimia/shiguang#53`（父工单 `#51` · 工程治理 Phase 0）  
> **审计基线**：分支 `feat/spec-19-launch-readiness`，commit `77a9490`  
> **审计范围**：`apps/web`、`packages/shared`、`apps/api` 中与 Moment Stream（拾光）、Chat 引用草稿、Artifacts（交付）及公开分享相关的代码、契约与测试。  
> **证据标注**：全文严格区分 **`[实测]`**（本轮直接执行测试/命令所得）、**`[静态判断]`**（基于当前源码逐行核对）与 **`[未验证推测]`**（未在真实浏览器/线上 Cloudflare Runtime/R2 实测的行为）。所有示例均为脱敏合成数据。

---

## 执行摘要

1. **核心红线基本成立**：`[实测]` + `[静态判断]` 静默录入、只写捕获 Webhook 与 SSRF 安全链接预览均不唤醒模型、不写 `outbox`、不创建 AI 运行；离线队列保留 `client_event_id` 与原 `happened_at`（注：代码字段名为 `happened_at`，旧版队列兼容字段为 `occurred_at`），软删除墓碑阻止旧事件复活。
2. **明确可复现缺陷 / 差异**：
   - **20 项引用草稿满载差异（核心登记）**：`[静态判断]` 同样调用 `mergePendingHandoff().slice(0, 20)`，**Moment 入口**（列表/详情/线索抽屉）静默截断、无提示、清空多选、关闭详情且移动端仍跳 `/chat`；**Artifact 入口**检测未入队时弹 `toast("引用已满，请先移除部分引用", "error")`、不写入、不跳 `/chat` 并停留原版本页。详见 §4。
   - **Artifact 历史引用标题泄露当前头**：`[静态判断]` `apps/api/src/durable/user-hub.ts:489` 的 `formatArtifactHandoff` 输出 `detail.artifact.title` 而非 `rev.title`。v1 改名发 v2 后，引用 `{ artifact_id, version: 1 }` 时正文与版本号是 v1，但注入模型的标题是 v2。
   - **已接受 `sendChat` 重试的幂等保护不对称**：`[静态判断]` `apps/api/src/durable/user-hub.ts:1747-1765` 对已删除的 Moment/空线索先查 `submissionByRequest` 并返回 `202` 原回执；但对已删除的 Artifact 版本**未做**该检查，直接抛 `400`。
   - **文档状态偏差**：`[静态判断]` `docs/arch/ARTIFACTS.md` 头部仍标注「设计已确认，待实现」，但 `web` 类型、修订快照、并发 `expected_current_version`、`artifact_shares`、`POST/PUT/DELETE /api/artifacts/:id/share`、`GET /share/:token` 与 `artifact-preview.html` 均已落地；另 `apps/api/src/durable/migrations.ts:57-61` 存在冻结 v1 迁移封装层（与 `AGENTS.md`「直接维护 `schema.ts`」的表述存在口径差，归入后续治理核对）。
3. **本轮定向测试证据**：`[实测]`
   - `@shiguang/api`：`6 passed (6)` test files，**`36 passed (36)`** tests（34.24s）
   - `@shiguang/web`：`7 passed (7)` test files，**`35 passed (35)`** tests（8.63s）

---

## 1. Moment Stream 跨层协作与规则归属

以合成示例说明：主人在周五 `2026-12-25T10:00:00.000Z` 补录一条发生在周一的爆胎记录（`client_event_id: "evt_synth_001"`、`happened_at: "2026-12-21T08:10:00.000Z"`、正文 `"后胎扎钉 https://example.com/shop #骑行"`、归属线索 `"修车"`、1 张图片 `moments/owner/<uuid>.png`）。

### 1.1 实际协作链路

```mermaid
flowchart LR
  Web["Web<br/>NewMomentSheet / moment-stream-store.ts"] --> Shared["packages/shared<br/>createMomentSchema / Moment*"]
  Web -->|"1. POST /api/moments/media"| MediaRoute["Worker Hono<br/>routes/moments.ts"]
  MediaRoute --> R2["R2 MEDIA<br/>moments/owner/*"]
  MediaRoute -->|"registerPendingMomentUpload"| Hub["UserHub DO<br/>user-hub.ts"]
  Web -->|"2. POST /api/moments"| MomentRoute["Worker Hono<br/>routes/moments.ts"]
  MomentRoute -->|"createMoment (锁 + 单事务)"| Hub
  Hub --> SQLite["DO SQLite<br/>moments / threads / tags / moment_attachments / moment_fts"]
  MomentRoute -.->|"waitUntil SSRF fetchLinkTitle"| LinkSvc["services/link-preview.ts"]
  LinkSvc -.->|"applyMomentLinkPreview"| Hub
  Hub -.->|"提交后广播 moments.updated"| WS["WSS → 客户端查询失效"]
```

### 1.2 按用户操作的规则归属矩阵

| 用户操作                    | Web 入口 / 状态                                                                                                                   | `packages/shared` 契约                                                                           | Worker HTTP 路由                                                                                                                                                                                                                                   | `UserHub` DO / Repo / SQLite                                                                                                                                                                                                          | R2 对象存储                                                                              | 证据等级                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------- |
| **保存一刻**                | `NewMomentSheet.tsx:174-205` → `moment-stream-store.ts:723-757` 固定 `client_event_id` 与 `happened_at`；无正文且无附件时禁用保存 | `createMomentSchema`（`contracts.ts:370-384`）：正文≤20000、附件≤20、标签≤20、正文或附件至少一项 | `routes/moments.ts:45-56` 参数校验、调用 DO、`waitUntil` 异步补抓链接标题；墓碑命中返回 `410 MOMENT_DELETED`                                                                                                                                       | `user-hub.ts:1261-1273` 加 `momentLifecycleLock`、单事务调 `repos/moments.ts:183-270`：查幂等/墓碑、写 `moments`、解析线索、写附件、消费 pending 上传、写标签、更新 `moment_fts`；提交后广播 `moments.updated`                        | 仅引用已上传的 `moments/owner/*` key，事务内不直连 R2                                    | `[静态判断]` + `[实测]` |
| **附件上传（Web）**         | `useMomentDraft.ts:67-86` → `moment-stream-store.ts:615-631`（图片压缩后单文件串行上传）                                          | `momentMediaUploadResponseSchema`（`contracts.ts:295-304`）                                      | `routes/moments.ts:251-278` `validateUpload` 校验类型/空文件/大小限制，写入 R2 后调 `registerPendingMomentUpload`；注册失败则回删 R2                                                                                                               | `moment-lifecycle.ts:86-98` 写 `moment_pending_uploads`（24h TTL）并 `syncAlarm()`；读取经 `routes/media.ts:20-23` 校验活跃附件或未过期 pending 租约                                                                                  | `moments/owner/<uuid>.<ext>`                                                             | `[静态判断]` + `[实测]` |
| **外部只写捕获（Webhook）** | 无（设置页生成/轮换/停用密钥）                                                                                                    | `momentCaptureRequestSchema`（`contracts.ts:418-431`）                                           | `routes/moments.ts:106-249`：独立凭证 `verifyMomentCaptureToken`（不走 Cookie 会话）；multipart 先全量 `validateUpload` 再上传（最多 10 文件），JSON 返回 `{ id, created }`，multipart 返回 `Moment`，均为 `201`；墓碑返回 `200 { deleted: true }` | 复用 `hub.createMoment`；提交事务内 `consumePendingMomentUploads`（注：multipart 走直传，无 pending 登记，失败由路由 `cleanupUploaded` 清理）                                                                                         | 幂等命中 / 墓碑 / 抛错时路由层 `cleanupUploaded` 删除本次新上传对象；提交成功才保留      | `[静态判断]` + `[实测]` |
| **失败回滚**                | 含上传件不入离线队列（`moment-stream-store.ts:741-745`），防止拆成纯文字；网络失败且无上传件才入 IndexedDB                        | —                                                                                                | 上传后注册 pending 失败立即 `media.delete(key)`；multipart 任意阶段失败全量 `cleanupUploaded`                                                                                                                                                      | 单 SQLite 事务内任意写入失败（如附件唯一约束冲突）整笔回滚 `moments`/`threads`/`moment_attachments`/`moment_tags`/`moment_fts`；软删后媒体入 `moment_media_gc`，30 天到期且二次核查零引用才删 R2                                      | R2 与 SQLite 非跨介质事务，靠「预检 + 失败清理 + 24h pending TTL + 30d GC 队列重试」兜底 | `[静态判断]` + `[实测]` |
| **分页**                    | `MomentStreamPage.tsx:167-180` `useInfiniteQuery`（每页 30 条），透传 `next_cursor`                                               | `momentListQuerySchema`（`contracts.ts:396-410`）：`limit` 1~100                                 | `routes/moments.ts:40-43` 原样透传                                                                                                                                                                                                                 | `repos/moment-reads.ts:59-64, 150-258`：复合游标 `<happened_at_ms>:<id>`，按 `(happened_at DESC, id DESC)` 排序并多取 1 条判定 `next_cursor`；同毫秒不重漏                                                                            | 不涉及                                                                                   | `[静态判断]` + `[实测]` |
| **搜索**                    | `MomentStreamPage.tsx:100-101, 415` `useDeferredValue` 触发查询；离线项本地过滤（`moment-stream-store.ts:547-592`）               | `momentListQuerySchema.q`（≤200 字）                                                             | 透传                                                                                                                                                                                                                                               | `repos/moment-reads.ts:212-252`：先走 `moment_fts`（trigram FTS5，收录正文、线索标题、标签、文件名、链接标题/域名/URL）；FTS 不可用、抛错或 **0 命中**时自动回退多表 `LIKE ESCAPE '\\'`                                               | 不涉及                                                                                   | `[静态判断]` + `[实测]` |
| **标签（Tags）**            | `MomentStreamPage.tsx` 胶囊筛选 + `TagManageDialog.tsx` CRUD；`useMomentDraft.ts` 解析内联 `#标签`                                | `createTagSchema` / `updateTagSchema`（`contracts.ts:315-325`）                                  | `routes/moments.ts:309-330`                                                                                                                                                                                                                        | `repos/tags.ts:19-171`：`normalizeTagName` 去前导 `#` 并截断 40 字；创建合并显式与内联标签（URL 内 `#anchor` 被提前剥离）；改名/删除同事务刷新关联 `moment_fts`；删标签不删一刻                                                       | 不涉及                                                                                   | `[静态判断]` + `[实测]` |
| **线索（Threads）**         | `ThreadsListView.tsx` 目录视图（**仅搜索标题与最近预览**）；`ThreadDrawer.tsx` 按发生时间正序详情与追记                           | `threadSummarySchema` / `threadDetailSchema`（`contracts.ts:327-368`）                           | `routes/moments.ts:281-307`                                                                                                                                                                                                                        | `repos/threads.ts:22-189`：`resolveOrCreateThreadId` 优先按未删 `thread_id`，失效不按名猜测；仅传 `thread_title` 时匹配同名或新建；列表单 SQL 聚合计数 + 子查询取最新预览（避免 N+1）；解散线索只将成员 `thread_id = NULL` 并刷新 FTS | 不涉及                                                                                   | `[静态判断]` + `[实测]` |

> **细微行为差异备注**：`[静态判断]` `POST /api/moments` 命中已删除 `client_event_id` 墓碑时返回 HTTP **`410 MOMENT_DELETED`**（`routes/moments.ts:48-53`），而 `POST /api/moments/capture` 命中墓碑时返回 HTTP **`200 { id, created: false, deleted: true }`**（`routes/moments.ts:227-230, 243-246`）。离线补传器只对 `410 / MOMENT_DELETED / GONE` 标记本地墓碑停止重试（`moment-stream-store.ts:500-505, 801-804`）。

---

## 2. 静默捕获、链接预览与离线幂等核查

### 2.1 零 AI 触发核查

| 路径              | 实际调用链                                                                                                                                      | 是否唤醒 LLM / 写 `outbox` / 建 Task                                                                                                                                  | 证据                                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Web 静默保存一刻  | `POST /api/moments` → `UserHub.createMoment` → SQLite 事务 → `broadcast({ type: "moments.updated" })`                                           | **否**。不调用 `harness`、不写 `outbox`、不写 `run_traces`、不新建非 `channel_root` 的 `task_runs`                                                                    | `[静态判断]` `user-hub.ts:1261-1273`；`[实测]` `apps/api/test/moments.test.ts:782-849`                                            |
| 只写捕获 Webhook  | `POST /api/moments/capture`（JSON / multipart）→ 独立令牌校验 → `UserHub.createMoment`                                                          | **否**。同上                                                                                                                                                          | `[静态判断]` `routes/moments.ts:106-249`；`[实测]` `apps/api/test/moments.test.ts:782-849`                                        |
| SSRF 安全链接预览 | `scheduleLinkEnrichment`（`routes/moments.ts:22-38`）→ `fetchLinkTitle`（`services/link-preview.ts:183-241`）→ `UserHub.applyMomentLinkPreview` | **否**。屏蔽私有 IPv4/IPv6/数值 IP/本地主机/重定向（最多 2 跳）/超时 3s / HTML 截断 128 KiB；仅写 `moment_attachments.title/domain` 与刷新 `moment_fts`，无变动不广播 | `[静态判断]` `services/link-preview.ts:1-242`、`user-hub.ts:1324-1337`；`[实测]` `apps/api/test/moments.test.ts:606-686, 782-849` |

### 2.2 离线队列、重连、刷新与重复提交核查

- **发生时间与幂等键冻结**：`[静态判断]` `moment-stream-store.ts:723-757` 在首次发出前即生成 `PendingMoment` 并固定 `client_event_id` 与 `happened_at`；重试与首发共用 `toCreateMomentRequest`（`moment-stream-store.ts:507-524`）。
- **旧版队列兼容（`occurred_at` → `happened_at`）**：`[静态判断]` IndexedDB 库为 `shiguang_pending_moments`（v2，含 `pending_captures` 与 `deleted_events` 两个 store）；`normalizeLegacyPendingMoment`（`moment-stream-store.ts:127-206`）兼容 `id / event_id / clientEventId` 与 `occurred_at`，并拒绝把携带非链接附件的旧记录降级为纯文字补传（置 `blocked_media: true`）。
- **并发刷新合并与顺序**：`[静态判断]` `flush` 通过内存 `flushPromise` 单例 + `navigator.locks("shiguang-offline-flush")` 合并挂载、联网与手动重试（`moment-stream-store.ts:668-680, 759-767`）；按 `happened_at` **从早到晚**发送；网络错误留队并 `break`，非网络错误留队并继续；遇 `410 / MOMENT_DELETED` 移除并写本地墓碑防无限重试；在途期间用户删除待同步项不会在失败回写时复活。
- **服务端唯一性与软删除防复活**：`[静态判断]` `idx_moments_client_event`（`migrations.ts:111`）保证非空 `client_event_id` 唯一；已删记录及已清理记录均可通过 `moments.deleted_at` 或 `moment_deletion_audit` 查到墓碑（`moment-lifecycle.ts:154-174`），重放不会重建或恢复。
- **SW 边界**：`[静态判断]` `apps/web/public/sw.js:44-84` 对 `/api/*`、`/ws`、`/share/*` 强制 `cache: "no-store"` 直透；仅处理 `POST /stream/share-target` 写入 `shiguang_share_target` 后 `303` 重定向 `/stream?shared=1`，激活时不清理 IndexedDB 离线队列。

**已有 PWA 与集成测试证据（`[实测]`）**：

- `apps/api/test/moments.test.ts`（15 tests passed）：事务回滚与重放、同毫秒复合游标分页、`client_event_id` 幂等、多模态上传安全、Threads/Tags CRUD 与 FTS、Webhook 鉴权/multipart、SSRF 防护、静默捕获/Webhook/链接预览零 AI 触发。
- `apps/api/test/moment-lifecycle.test.ts`（3 tests passed）：软删后列表/详情/引用/`/api/media/:key` 立即阻断、拒绝旧 `client_event_id` 复活、30 天恢复零 AI 触发、GC 重试与审计。
- `apps/api/test/thread-summary.test.ts`（2 tests passed）：线索排序、并列预览与 100 条线索无 N+1 查询预算。
- `apps/web/src/test/pwa-offline.test.tsx`（8 tests passed）：旧版 `occurred_at` 迁移、拒绝附件降级、并发删除防复活、断网重试保原 `happened_at`、410 停止循环、并发 flush 合并、`vite:preloadError` / 426 更新恢复横幅保留草稿。
- `apps/web/src/test/moment-stream.test.tsx`（9 tests passed）：丢失确认重放一次、保留上传 key 且不把媒体半截入队、离线投影/去重/按时间正序 flush、Share Target 单次消费、按 ID 深链不展开线索、时间轴/线索抽屉/无损聊聊。
- **覆盖缺口**：`[未验证推测]` 真实浏览器中 IndexedDB v1→v2 `onupgradeneeded` 跨版本升级、多标签页 `navigator.locks` 争用、Android PWA 实际系统分享唤醒 `sw.js` 均未在本轮真机实测。

---

## 3. 「和拾光聊聊」双端链路与引用解析

### 3.1 桌面双栏与移动单列差异

| 维度                            | 桌面双栏（`≥960px`，`DESKTOP_MEDIA_QUERY`）                                                                                      | 移动单列（`<960px`）                                                                                                    | 源码位置                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 布局容器                        | `Layout.tsx:187-238`：`Resizable` 左栏常驻 `ChatPane`，右栏渲染 `Outlet` / 默认 `MomentStreamPage`（可收起右侧面板）             | `Layout.tsx:241-278`：单列 `<main>` + 底部 4-Tab 悬浮胶囊（`聊天 / 简报 / 拾光 / 记忆`），交付由顶栏或消息卡进入        | `apps/web/src/components/Layout.tsx`                            |
| 点击「和拾光聊聊」/「整条聊聊」 | 调用 `writePendingHandoff(...)` 写入 `sessionStorage["shiguang:pending-handoff"]` 并通知订阅者；**不跳转路由**，右栏保持阅读位置 | 同样写入 `sessionStorage`，**并额外执行 `navigate("/chat")`**                                                           | `MomentStreamPage.tsx:352-358`、`ArtifactDetailPage.tsx:99-100` |
| 聚焦与草稿同步                  | `ChatPane` 通过 `subscribePendingHandoff` 立即同步胶囊并 `requestAnimationFrame(() => inputRef.current?.focus())`                | 挂载 `/chat` 时通过 `useState(() => readPendingHandoff())` 初始化胶囊（注：未自动 `focus()`，需等待订阅触发或用户点击） | `ChatPage.tsx:123-125, 151-155`                                 |

### 3.2 核心承诺核对

| 承诺                                  | 实际观察                                                                                                                                                                                                                                                                                                                                                                                                                                               | 证据                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| **草稿引用可移除**                    | 每颗胶囊带独立移除按钮 `removeHandoffItem`（`ChatPage.tsx:314-320`）；>1 项时显示「清空」按钮 `removeHandoff`（`ChatPage.tsx:308-312, 544-553`）；移除最后一项调 `clearPendingHandoff()` 删除 `sessionStorage` 键并重新聚焦输入框。                                                                                                                                                                                                                    | `[静态判断]`                                                                                           |
| **带入绝不自动发送**                  | 所有 `queueHandoff` / `quoteToChat` 仅调用 `writePendingHandoff`；只有用户点击发送按钮或按 `Mod+Enter` 触发 `submit()` 才调 `POST /api/chat/send`。                                                                                                                                                                                                                                                                                                    | `[静态判断]` + `[实测]` (`moment-stream.test.tsx`, `artifacts.test.tsx`, `artifact-versions.test.tsx`) |
| **原始记录保持不变**                  | 服务端 `sendChat` 仅只读调用 `resolveMomentHandoff` 并将实际 `source_moment_ids` / `source_artifact_refs` 写入 `pi-durable` 用户输入记录；不改写 `moments` / `threads` / `updated_at`，无“已移交”标记。                                                                                                                                                                                                                                                | `[静态判断]` + `[实测]` (`moments.test.ts:782-849`)                                                    |
| **显式发送才精确解析**                | `repos/moment-reads.ts:288-329` 仅取显式 `handoff_moment_ids` 与显式 `handoff_thread_ids` 未删成员的并集，按 ID 去重、`(happened_at ASC, id ASC)` 排序；**只有明确选中线索才带 `thread_title`**，不扩邻近记录。                                                                                                                                                                                                                                        | `[静态判断]` + `[实测]` (`moments.test.ts:743-780`)                                                    |
| **失效引用新发送 vs 已接受重试**      | **新发送**：任一缺失/已删 Moment 或空/已删 Thread → `resolveMomentHandoff` 返回 `null` → 查无既有 `requestId` → 抛 `400`，前端 `onError` 回滚乐观消息并保留文本与 `handoffItems`（**注意**：`ChatPage.tsx:247-251` 保留了 `handoffItems`，没有清空草稿）。**已接受重试**：同 `channel` + 同 `client_event_id` 构成 `requestId = chat:${channel}:${client_event_id}`；Moment/Thread 失效路径会先查 `submissionByRequest`，命中则返回 **`202` 原回执**。 | `[静态判断]` `user-hub.ts:1745-1765`；`[实测]` `moments.test.ts:688-741`                               |
| **已发现不对称缺陷（Artifact 重试）** | 若已接受的 `sendChat` 携带 `artifact_refs`，且该 Artifact 随后被删除，重试同一 `client_event_id` 时，代码在 `user-hub.ts:1762-1765` 直接抛 `400 "引用的交付版本已失效，请移除后重试"`，**未**先查 `submissionByRequest` 返回原回执。                                                                                                                                                                                                                   | `[静态判断]` `user-hub.ts:1762-1765`                                                                   |

> **另一前端重试细节**：`[静态判断]` `ChatPage.tsx:212-220` 每次点击发送都在 `mutationFn` 内生成新的 `crypto.randomUUID()` 作为 `client_event_id`；网络抖动导致前端未收到回执时，用户手工再点发送会生成**新的** `client_event_id` 而非复用原发送 ID。

---

## 4. 20 项草稿容量上限审计（核心差异登记）

`packages/shared/src/contracts.ts:489, 883-885` 与 `apps/web/src/lib/handoff.ts:11, 98-104` 共同定义上限：

- 引用草稿队列 `MAX_ITEMS = 20`（三种类型合计共享 `sessionStorage["shiguang:pending-handoff"]`）。
- 服务端 `chatSendSchema` 另分别限制：`handoff_moment_ids ≤ 20`、`handoff_thread_ids ≤ 10`、`artifact_refs ≤ 20`（**注**：前端未对 `handoff_thread_ids` 单独限制 10 项，若用户在 20 项草稿中加入 >10 条线索，前端允许入队，发送时服务端 Zod 校验会返回 400）。

### 4.1 满 20 项草稿实操对照表（可复现差异）

前置条件：`sessionStorage["shiguang:pending-handoff"]` 已含 20 条**不同**引用项（例如 `mom_1`..`mom_20`）。

| 观察维度         | 新增 1 条 Moment（卡片/详情）                                                            | 新增 1 条 Thread（线索抽屉）                    | 批量新增超剩余容量（例：已满 18，再选 5 条 Moment） | 新增 1 个未入队 Artifact 指定版本（`?v=2`）             | 新增 1 个**已入队**的同一 Artifact 版本                      |
| ---------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------ |
| **代码入口**     | `MomentStreamPage.tsx:352-358`（卡片/详情 `onHandoff`）                                  | `MomentStreamPage.tsx:894-901` → `queueHandoff` | `MomentStreamPage.tsx:814-826` → `queueHandoff`     | `ArtifactDetailPage.tsx:92-101` `quoteToChat`           | `ArtifactDetailPage.tsx:92-101` `quoteToChat`                |
| **实际入队结果** | `mergePendingHandoff().slice(0, 20)` **静默丢弃**第 21 项，保留原 20 项                  | 同左，**静默丢弃**                              | **静默保留前 2 项**（填满 20），丢弃后 3 项         | `merged.some(...)` 为 `false`，**不写入**，保留原 20 项 | `dedupeItems` 保留原项，`.some(...)` 为 `true`，重写原 20 项 |
| **Toast / 提示** | **无任何提示**                                                                           | **无任何提示**                                  | **无任何提示**（用户不知哪 2 条进了、哪 3 条没进）  | **`toast("引用已满，请先移除部分引用", "error")`**      | **无提示**                                                   |
| **选择状态保留** | 多选列表本就无该项；**详情抽屉被 `MomentDetailSheet.tsx:593-594` 立即 `onClose()` 关闭** | 线索抽屉保持打开（桌面）                        | **`setSelectedIds([])` 强制清空全部 5 条选择**      | 停留在原 `?v=2` 页面，版本与视图保留                    | 停留在原 `?v=2`（桌面）或跳 `/chat`（移动）                  |
| **桌面焦点**     | 触发 `writePendingHandoff` → `ChatPane` 订阅仍会 **`inputRef.current?.focus()`**         | 同左                                            | 同左                                                | 未调用 `writePendingHandoff`，**焦点不跳左栏**          | 触发 `writePendingHandoff` → 聚焦左栏输入框                  |
| **移动端导航**   | **仍执行 `navigate("/chat")`**（空跑跳转）                                               | **仍执行 `navigate("/chat")`**                  | **仍执行 `navigate("/chat")`**                      | **不跳转**，停留 `/artifacts/:id?v=2`                   | 执行 `navigate("/chat")`                                     |
| **证据等级**     | `[静态判断]`（逻辑 100% 确定，未写自动化测试）                                           | `[静态判断]`                                    | `[静态判断]`                                        | `[静态判断]`                                            | `[静态判断]`                                                 |

### 4.2 独立差异登记（待人工拍板的产品决策）

- **差异编号**：`DIFF-HANDOFF-20`
- **现象**：Moment/Thread 的 `queueHandoff` 缺乏入队结果检查，满载与批量超额时出现「静默丢弃 + 清空选择 + 详情关窗 + 移动端仍跳 `/chat`」，与 `ArtifactDetailPage.quoteToChat` 的「显式报错 + 拒绝跳转 + 保留现场」行为完全不一致。
- **保留给人工判断的交互决策**（本报告不做擅自定案）：
  1. 批量选择超剩余容量（如剩 2 位、选了 5 条）时，应 **「全部拒绝并保留选择」** 还是 **「填入前 2 条、保留未放入的 3 条选择并提示」**？
  2. 满 20 项时，是否应统一把「满载/超额校验 + 线索 10 项上限校验」下沉到 `handoff.ts` 的纯函数结果对象中（返回 `{ added, skipped, reason }`），由各页面统一展示提示、决定是否关窗与跳转？
  3. 当点击的对象**已在**草稿中且草稿已满 20 项时，桌面/移动是否应视为「幂等成功（去重并跳转/聚焦）」并配轻提示（如「已在引用中」），而非误报已满？
  4. 桌面端满载拒绝时，焦点是留在当前按钮以便用户重试/调整，还是跳到左侧 Chat 输入框让用户先删除胶囊？

---

## 5. Artifacts 私有交付、版本引用与公开分享审计

### 5.1 私有快照与不可变版本引用

- **数据模型与当前实现状态**：`[静态判断]` `apps/api/src/durable/migrations.ts:251-312` 中 `artifacts` 存当前头 `current_version`，`artifact_revisions` 每版独立存储 `title / type / language / summary / base_version / mime_type / content_text / r2_key / size_bytes / sha256 / change_note / task_id / run_id / source_machine_id / source_machine_path`。
- **并发与基线保护**：`[静态判断]` + `[实测]` `publishArtifactRecord`（`repos/artifacts.ts:138-262`）要求修订必填 `artifact_id / base_version / expected_current_version`，缺失基线返回 `404`，头不匹配返回 `409 VERSION_CONFLICT`；事务外先准备字节并用 `If-None-Match: *` 写 `artifacts/<id>/<blob_id>`，提交失败查 `isArtifactObjectReferenced` 才清理（`artifact-publication.ts:81-143`）。
- **新版本不污染旧引用核查**：
  - `GET /api/artifacts/:id` 跟随最新头；`GET /api/artifacts/:id/versions/:version` 固定查 `artifact_revisions` 该版；非法 `?v=` 返回 `400`/页面报错，缺失返回 `404`，**均不回退最新版**（`routes/artifacts.ts:13-18, 70-75`；`artifact-versions.test.tsx:152-211` `[实测]`）。
  - 下载接口 `GET /api/artifacts/:id/versions/:version/download` 使用 `revision.title/version/mime_type/sha256` 并校验 SHA-256（`routes/artifacts.ts:77-118`）；设备离线或移除后仍可读取（`artifact-publication.test.ts:433` `[实测]`）。
  - 消息卡片 `ArtifactPart` 与任务状态块 `artifact_ref` 统一链接 `/artifacts/:id?v=N` 并查 `artifactVersionQuery(id, version)`（`MessageView.tsx:44-64, 85-86, 182-191`；`chat-references.test.tsx:50-100` `[实测]`）。
  - **`artifact.published` 实时广播不移动历史版本**：`[实测]` `artifacts.test.tsx:132-243`。
  - **缺口**：`[静态判断]` `apps/api/src/durable/user-hub.ts:489` 的 `formatArtifactHandoff` 拼接标题时使用了 `detail.artifact.title`（主表最新标题），应改为 `rev.title`（该版标题）。`publish_artifact` 写入时，若 v1 叫「初稿」、v2 改叫「终稿」，在 Chat 里引用 v1 时模型收到的提示头会错显示「终稿 (v1)」。

### 5.2 公开分享授权、更新与撤销

| 维度                              | 实际行为                                                                                                                                                                                                                                                                                                                                               | 证据                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| **默认关闭开关**                  | 仅当 `PUBLIC_SHARE_ENABLED === "true"` 且非 Recovery/Maintenance 模式才开放写/读；默认返回 `403`（管理）或空 `404`（公开面）。                                                                                                                                                                                                                         | `[静态判断]` `routes/share.ts:29-32, 141, 161, 187`；`[实测]` `artifact-sharing.test.ts:184`                                  |
| **会话与 CSRF 防护**              | `/api/artifacts/:id/share` 仅接受主人 `Cookie` 会话（**即使附带有效 Bearer 也不放行**）；写操作校验同源 `Origin` 与 `Sec-Fetch-Site`。                                                                                                                                                                                                                 | `[静态判断]` `http/middleware.ts:56-103`；`[实测]` `artifact-sharing.test.ts:154`                                             |
| **单链接、代次与一次展示**        | 每份交付最多一条 `artifact_shares` 记录；`POST` 生成 32 字节 base64url token，库内只存 `token_hash` (SHA-256)，原 URL `/share/:token` 仅创建响应返回一次（前端 `ArtifactShareDialog.tsx:28-33` 刻意不入 Query/Mutation 缓存）；`share_epoch` 每次创建/更新/撤销单调递增，撤销后不归零。                                                                | `[静态判断]` `artifact-shares.ts:95-166`、`ArtifactShareDialog.tsx:28-33`；`[实测]` `artifact-share-lifecycle.test.ts:59-133` |
| **私下续改不自动公开 / 换版换绑** | 仅 `PUT { version, binding_id }` 经主人再次确认才改变公开版本并随机换新 `binding_id`；旧 `download/:binding_id` 立即失效，防止旧页面误下新版。                                                                                                                                                                                                         | `[静态判断]` `artifact-shares.ts:135-147`；`[实测]` `artifact-sharing.test.ts:62-153`                                         |
| **撤销与删原件联动**              | `DELETE /api/artifacts/:id/share` 须带 `If-Match: <binding_id>`；`DELETE /api/artifacts/:id` 在同一事务内同步调用 `revokeArtifactShareForDeletedArtifact`；30 天内恢复私有交付**绝不恢复**旧公开链接（`artifact-gc.ts:144`）。                                                                                                                         | `[静态判断]` `artifact-shares.ts:212-241`、`artifact-gc.ts:116-167`；`[实测]` `artifact-share-lifecycle.test.ts:134`          |
| **匿名响应与预览隔离**            | `apps/api/src/index.ts:11-20` 将 `/share` 与 `/share/*` 分流至 Hono，响应均设 `Cache-Control: private, no-store`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`、`nosniff`；`web` 类型走 `/artifact-preview.html` 双层 `sandbox="allow-scripts"` + `default-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'`。 | `[静态判断]` `routes/share.ts:46-56, 100-128`、`public/artifact-preview.html:1-71`、`ArtifactPreview.tsx:129-168`             |
| **安全细节待核查**                | `ArtifactPreview.tsx:140, 161` 与 `routes/share.ts:110` 向沙箱 iframe `postMessage` 使用了 targetOrigin `"*"`（因子帧为 opaque origin `"null"`，符合 iframe 沙箱约束，但需真机核查与 `artifact-preview.html` 仅接受一次父消息的组合边界）；真实浏览器对恶意 HTML 的外连/跳转/表单阻断尚未在本轮实测。                                                  | `[静态判断]` / `[未验证推测]`                                                                                                 |

### 5.3 一刻「本地分享」与交付「公开分享」边界对比

| 对比项                              | Moment / Thread 本地分享                                                                                                              | Artifact 公开分享                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **代码实现**                        | `ShareMomentModal.tsx` + `lib/share-card.ts`                                                                                          | `ArtifactShareDialog.tsx` + `routes/share.ts` + `artifact-shares.ts`         |
| **是否创建服务端凭证 / 公网链接**   | **否**。全程本地 Canvas 生成 PNG（仅拉取同源图片带 Cookie）、复制文字、系统 `navigator.share`、打印 PDF；**绝不签发 `/share/:token`** | **是**。须主人点击确认且 `PUBLIC_SHARE_ENABLED=true`，生成 `/share/:token`   |
| **通用 `/api/media/:key` 暴露风险** | 仅允许 `moments/owner/*`（且须活跃附件或未过期 pending 租约）、头像与导入件                                                           | **禁止**通过 `/api/media/:key` 访问 `artifacts/*`（`routes/media.ts:17-22`） |
| **撤销能力**                        | 本地副本/图片一旦导出不可撤回                                                                                                         | 服务端随时可撤销；后续匿名请求立即返回空 `404`（已保存副本不可撤回）         |

---

## 6. 行为保护清单（Behavior Protection Matrix）

| 场景                                 | 产品承诺                                            | 当前观察                                       | 已有测试（`[实测]`）                                                                                                                 | 缺口                                                                                                      | 验证入口（桌面 + 移动）                                       |
| ------------------------------------ | --------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 静默保存 / 只写捕获 / 链接预览       | 不触发 LLM 推理、不发聊天消息                       | 符合                                           | `api/test/moments.test.ts`                                                                                                           | 真实外部 HTTP 抓取与并发 `waitUntil` 仅靠 Mock fetch 测                                                   | API 集成测试 + 桌面/移动 `/stream` 新增含链接一刻检查 `/chat` |
| 附件上传与失败回滚                   | 上传失败不拆出纯文字；DB 失败整笔回滚；R2 不泄漏    | 符合                                           | `api/test/moments.test.ts`、`web/src/test/moment-stream.test.tsx`                                                                    | 缺「上传 1 张图后断网提交」的端到端 Playwright 验证                                                       | 桌面/移动 `/stream` `＋` 按钮上传并模拟断网                   |
| 发生时间排序 / 同毫秒分页 / 离线补传 | 补录排到发生日；同毫秒不重漏；重连保原时间且不重复  | 符合                                           | `api/test/moments.test.ts`、`web/src/test/pwa-offline.test.tsx`、`moment-stream.test.tsx`                                            | 缺真实浏览器 IDB v1→v2 升级与 Android Share Target 真机验证                                               | 桌面/移动 `/stream` + DevTools Offline 模拟                   |
| 线索正序 / 解散保记录 / 标签隔离     | 线索按发生时间正序；删线索只解绑；删标签不删一刻    | 符合                                           | `api/test/moments.test.ts`、`thread-summary.test.ts`、`web/src/test/moment-stream.test.tsx`                                          | 缺移动单列返回时筛选/滚动位置恢复验证                                                                     | 桌面右栏抽屉 / 移动 `/stream/threads/:id`                     |
| FTS 搜索与 LIKE 回退                 | 正文/线索/标签/附件均可搜，FTS 异常平稳降级         | 符合                                           | `api/test/moments.test.ts`                                                                                                           | 缺目录搜索与时间流搜索空结果边界的 Web 单测                                                               | 桌面/移动 `/stream` 搜索框                                    |
| 「和拾光聊聊」双端引用               | 可移除、带入不发送、原记录不变、精确解析            | 符合                                           | `api/test/moments.test.ts`、`web/src/test/moment-stream.test.tsx`、`handoff.test.ts`                                                 | 缺「移动单列带入后点击移除胶囊再返回 `/stream`」交互测试；缺「网络失败保留同 `client_event_id` 重试」测试 | 桌面双栏（`1440×900`）/ 移动单列（`375×812`）                 |
| 20 项草稿容量与批量超额              | 行为一致、明确反馈、不误清空/误跳转                 | **不一致（`DIFF-HANDOFF-20`）**                | `web/src/test/handoff.test.ts` 仅测纯函数 `.slice(0, 20)`                                                                            | **无 UI 级满载与批量超额测试**；无前端 10 条线索上限校验                                                  | 桌面/移动 `/stream` 与 `/artifacts/:id?v=N` 预填 20 项实测    |
| 失效引用新发送 vs 重试               | 新发送拒 400 并保草稿；已接受重试返回原回执         | Moment 符合；**Artifact 重试缺幂等检查**       | `api/test/moments.test.ts`（仅测 Moment）                                                                                            | **缺 Artifact 删除后同 `client_event_id` 重试的测试**                                                     | API `sendChat` 测试 + Web `/chat`                             |
| Artifact 私有版本与不可变引用        | `?v=N` 锁定版本，新版本不污染旧卡/下载/引用         | 基本符合；**`formatArtifactHandoff` 标题读头** | `api/test/artifact-publication.test.ts`、`web/src/test/artifacts.test.tsx`、`artifact-versions.test.tsx`、`chat-references.test.tsx` | **缺 v1→v2 改名后 `formatArtifactHandoff` 模型输入标题断言**                                              | 桌面左聊右看 / 移动全屏 `/artifacts/:id?v=1`                  |
| Artifact 公开分享与撤销              | 默认关、仅主人 Cookie+CSRF、单链接、撤销/删除即失效 | 符合                                           | `api/test/artifact-sharing.test.ts`、`artifact-share-lifecycle.test.ts`                                                              | 缺真实浏览器验证 `artifact-preview.html` 阻断恶意 HTML 外连/跳转                                          | `/artifacts/:id` 公开分享弹窗 + 匿名访问 `/share/:token`      |
| 一刻本地分享 vs 交付公开分享         | 一刻永不签发 `/share/:token`                        | 符合                                           | `web/src/test/moment-stream.test.tsx`（含文案格式）                                                                                  | 缺 `ShareMomentModal` PNG 生成与附件勾选交互测试                                                          | 桌面/移动卡片分享按钮                                         |

---

## 7. Phase 3 试点迁移建议（最小纵向切片）

建议以 **Moment Stream 读/引用边界** 作为首个纵向重构试点（风险低于 `UserHub` 调度核心，且已有 71 条定向测试兜底）。

### 7.1 必要的先行整理（Phase 2 / 试点前必做）

1. **人工拍板 `DIFF-HANDOFF-20`**：确定满 20 项与批量超额的统一交互契约，先补齐 UI 测试（Moment/Thread/Artifact 三入口满载 + 批量超额）。
2. **修复 2 处极小且高价值的语义缺陷（独立小 PR，不夹带重构）**：
   - `user-hub.ts:489`：`detail.artifact.title` → `rev.title`（补单测）。
   - `user-hub.ts:1762-1765`：Artifact 校验失败前补 `submissionByRequest` 幂等判断（补单测）。
3. **补齐契约/文档口径**：同步更新 `docs/arch/ARTIFACTS.md` 顶部状态（已落地部分 vs 待真机验收部分）；记录 `apps/api/src/durable/migrations.ts` 与 `AGENTS.md` 关于 schema 维护方式的一致性决议。

### 7.2 最小纵向迁移批次

| 批次        | 垂直切片                                                                  | 边界与目标                                                                                                                                                                   | 必须保留的行为                                                                                                  | 回退办法                                                                   |
| ----------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Slice 1** | **Handoff 队列决策纯模块**（`apps/web/src/lib/handoff.ts`）               | 收敛 `addPendingHandoff(current, incoming)` 纯函数，返回 `{ next, added, skipped, reason }`，让 Moment/Thread/Artifact 三入口复用同一容量与线索上限逻辑                      | `sessionStorage` 键名与数据结构不变；去重规则不变；带入不发送；`handoff.test.ts` 全绿                           | 单文件/单模块 `git revert`，零服务端/存储 schema 变更                      |
| **Slice 2** | **Moment 写与生命周期领域服务**（从 `UserHub` 抽出 `MomentService` 接口） | 将 `createMoment / updateMoment / deleteMoment / restoreMoment / applyMomentLinkPreview` 的锁、事务编排与广播抽象为独立模块，`UserHub` 仅保留 RPC 入口与 `assertOperating()` | 单事务原子回滚、墓碑 `410` vs Webhook `200`、零 AI 触发、`moments.updated` 提交后广播、`moment_media_gc` 重试   | `UserHub` 保留同签名委托方法，出问题切回旧方法调用即可，无 SQLite 结构变更 |
| **Slice 3** | **Chat 引用解析与发送前校验模块**（`resolveChatReferences`）              | 把 `sendChat` 中 Moment/Thread/Artifact 解析、幂等回执查询与上下文格式化（修复 `rev.title`）抽离成纯编排函数                                                                 | 失效新发送 400、已接受重试 202、精确引用范围（不扩线索/邻近记录）、零原记录修改                                 | 保留 `UserHub.sendChat` 既有签名与测试基线，单 PR 回滚                     |
| **Slice 4** | **Artifact 分享与发布投影收敛**（`ArtifactService` 读投影核查）           | 在不动 `artifact_shares` 表与 `routes/share.ts` 安全头的前提下，统一私有/公开/Handoff 的修订投影辅助函数                                                                     | `Cookie+CSRF` 鉴权、`share_epoch` 单调递增、`binding_id` 换版失效、撤销不恢复、`/share/*` `no-store` 与沙箱 CSP | 保持 HTTP 路由与 SQLite schema 冻结，回滚仅影响投影封装层                  |

### 7.3 试点准出与验收标准

- 每批提交均须通过：`pnpm typecheck`、`pnpm lint`、本报告第 6 节对应的 `@shiguang/api` 与 `@shiguang/web` 定向测试套件、以及 `pnpm build`（由总控统一执行）。
- 涉及 UI 的批次（Slice 1）须额外在 `1440×900`、`960×768` 与 `375×812` 三档视口核查桌面双栏与移动单列的引用胶囊、满载提示与焦点/返回路径。
