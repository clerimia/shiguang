# RFC-0005：Moment Stream（一刻、时间流与线索）

术语见[词汇表](../../GLOSSARY.md)，用户路径与验收规则见[产品规格 Epic 2](../PRODUCT.md#moment-stream)，存储权限见 [RFC-0001](STORAGE.md)。

## 1. 先确定什么拥有身份

**Moment 是用户保存、修改、移出线索、删除和引用的最小记录。** Moment Stream 按发生时间组织这些记录，保存一刻不需要加载整条时间流。Thread 有独立的名字和身份，但不拥有成员的生命周期。

```text
                           同一批 Moment
                              │
             ┌────────────────┼────────────────┐
             ↓                ↓                ↓
    Moment Stream          Thread             Tag
    发生时间倒序        同一件事正序       跨事情按词筛选
    C · X · B · A        A · B · C          B · …
```

| 概念       | 身份与关系                                                      | 不由它决定                                             |
| ---------- | --------------------------------------------------------------- | ------------------------------------------------------ |
| Moment     | 独立 ID；一刻可有多项有序附件、多个标签，沿用零或一条线索       | 首条、最新、置顶、被引用过都不会变成一种新记录         |
| Thread     | 独立 ID；允许零成员；改名不重写成员正文                         | 第一条不是根，删最早一刻不解散线索；解散线索只解除关系 |
| Tag        | 一刻与标签多对多；删除标签不删一刻                              | 不建立先后关系。不因标签同名自动生成线索               |
| Attachment | 隶属一刻的内容项；媒体引用存储对象，链接保存 URL 和预览         | 展示 URL 不是存储键；链接预览完成不是新一刻            |
| 保存尝试   | 一次提交及其重放用同一 `client_event_id` 关联，外部入口可不提供 | 不是 Moment ID；两次主动保存相同正文不按文本合并       |

**为什么不做多线索或父子树**：目前选择器、写入契约和持久化都表达一个可空归属。用标签满足横向归类；只有出现必须同时在两条独立叙事中维护同一刻的场景，才重新讨论多对多。不要为一次命名调整新增表、部署单元或另一种 ID。

### 三个时间回答三个问题

| 时间                   | 谁使用                                                                    | 验收例子                                                             |
| ---------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `happened_at` 何时发生 | 主流按 `(happened_at, id)` 降序，线索详情按同一对键升序；页面以本地日分组 | 周五补周一，出现在周一。相同毫秒分页不能重漏；置顶是筛选，不参与排序 |
| `created_at` 何时落库  | Dreaming 用创建时间和同毫秒已处理 ID 确认增量；离线队列另有本地入队时间   | 周五补录仍能进入之后的批次。失败不确认，乱序完成不回退               |
| `updated_at` 何时修改  | 修改痕迹及空线索排序回退                                                  | 改名不把旧记录提到今天；非空线索取最近发生时间，保留既有并列次序     |

## 2. 入口与数据流

[共享契约](../../packages/shared/src/contracts.ts) 定义 `Moment`、`MomentAttachment`、`ThreadSummary`、`ThreadDetail`、`Tag`。Web 页面入口仍为 `/stream`；它是视图地址，不是单条记录的资源名。

| 动作         | 入口                                                                         | 结果                                                                                                               |
| ------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 时间流与一刻 | `GET /api/moments`、`POST /api/moments`、`GET/PATCH/DELETE /api/moments/:id` | 主流使用发生时间与 ID 的复合游标。`/stream/moments/:momentId` 按 ID 加载详情，不要求该记录在已加载页内，不展开线索 |
| 线索和标签   | `/api/moments/threads`、`/api/moments/tags` 及各自的 `/:id`                  | `/stream/threads/:threadId` 打开正序详情。追记是预选 `thread_id` 后创建独立的一刻                                  |
| 上传与速记   | `POST /api/moments/media`、`POST /api/moments/capture`                       | 前者需要会话，后者只认独立捕获令牌；在 `/api/settings/moment-capture` 管理，`/rotate` 轮换                         |
| 引用         | `POST /api/chat/send`                                                        | `handoff_moment_ids` 选一刻，`handoff_thread_ids` 选线索，实际发送的记录 ID 写入消息来源                           |

所有外部请求先经 Worker。保存不唤醒模型，不新建任务，不向 Outbox 写 AI 消息。`moments.updated` 仅用于通知视图刷新；链接标题由独立、安全的 HTML 预览路径补充。

## 3. 从输入到持久化

### 首发与离线补传

- [捕获](../../apps/web/src/lib/moment-capture.ts) 固定一次提交的事件 ID 和发生时间。网页输入与系统分享走同一份草稿；从线索发起只预选归属。正文或附件至少有一项，标签不能独立成文。
- [离线队列](../../apps/web/src/lib/stream-offline.ts) 与首发复用 `toCreateMomentRequest`。只有不含上传件的记录可暂存，IndexedDB 库为 `shiguang_pending_moments`，键为 `client_event_id`。内存回退不保证跨重启。上传失败不拆出文字单独保存。
- 挂载、联网与手动重试共用一次队列刷新，按发生时间从早到晚发送。网络错误留队并停止，其他错误留队但继续。页面按事件 ID 排除已有服务端结果的待同步项，本地占位 ID 不用于 Chat 引用。
- 服务端对存活记录的同一事件 ID 返回原结果。软删除不释放事件 ID，不将重试解释为恢复。没有事件 ID 不按正文去重。

### 一刻的写入规则

[网关](../../apps/api/src/http/routes/moments.ts) 负责校验、媒体上传和响应；[UserHub](../../apps/api/src/durable/user-hub.ts) 在一次 SQLite 事务内完成[一刻写入](../../apps/api/src/durable/repos/moments.ts)、关联数据及[全文索引](../../apps/api/src/durable/repos/moment-index.ts)更新，提交后才广播。R2 与 SQLite 不共享事务，速记多文件先全部预检再上传，幂等命中仅清理本次产生的对象。JSON 速记返回 `{ id, created }`，multipart 返回一刻，均为 201。

- 附件按序存储。媒体用 `r2_key` 作为存储引用，`url` 仅供展示；链接用 URL、标题和域名。图片不另设主图字段。新建时上传件在显式链接前。编辑省略附件不整批替换，传 `[]` 表示清空显式附件，正文中的裸链接仍按规则提取。
- [线索](../../apps/api/src/durable/repos/threads.ts) 以 ID 为准。指定 ID 已失效时不按名称猜测；仅提供标题时匹配有效同名线索，否则新建。更新省略归属表示保持，`null` 表示移出。
- [标签](../../apps/api/src/durable/repos/tags.ts) 与一刻多对多。创建合并显式和内联标签；编辑提供列表则替换，只改正文时按原规则补入内联标签。线索或标签改名、解散或删除后，在同一事务内刷新受影响的索引。

## 4. 当前数据库结构

[数据库初始化](../../apps/api/src/durable/schema.ts) 只定义当前结构。`initializeSchema` 从空库直接建表、索引和 FTS，`seedDatabase` 补齐默认项。重复执行不覆盖已有资料、任务计划或节律状态。开发时修改结构应使用新的空库验证，不在启动时重建或清空用户库。Cloudflare 注册 `UserHub` 的平台声明与应用 SQLite 结构无关。

```text
threads 1 ─── 0..N moments 1 ─── 0..N moment_attachments
                      │
                      ├── moment_tags ── tags
                      └── moment_fts（可重建搜索数据）
```

`moments.thread_id` 可空；关联表和索引用 `moment_id`，媒体位于 R2 `moments/owner/`。`moment_fts` 收录正文、线索标题、标签、文件名、链接标题、域名和 URL；FTS 不可用、查询失败或无命中时走 LIKE。线索目录的搜索只匹配标题与最近预览，不代表所有成员的全文检索。

## 5. 读者与引用范围

- [一刻读取](../../apps/api/src/durable/repos/moment-reads.ts) 按用途批量读取附件、标签和线索信息。`resolveMomentHandoff` 只取显式一刻与显式线索有效成员的并集，按 ID 去重、发生时间与 ID 正序。仅明确引用线索才带标题，不附带邻近记录。任何失效引用或空线索都会拒绝新发送；已接受消息的重试返回原回执。
- [引用草稿](../../apps/web/src/lib/handoff.ts) 按种类与 ID 去重，最多 20 项。发送契约分别限制 20 个一刻 ID 与 10 个线索 ID。移除胶囊不改原文；只有用户主动发送才解析引用。
- [本地分享](../../apps/web/src/lib/share-card.ts) 不创建公网凭证。[Dreaming](../../apps/api/src/durable/repos/dreaming.ts) 按落库进度选批，[简报和日记](../../apps/api/src/agent/daily.ts) 按各自窗口读取。Bot 通过 `moment_search` 只读检索，不写回原记录。

验收入口：[初始化与重入](../../apps/api/test/schema.test.ts)、[一刻与模型实际输入](../../apps/api/test/moments.test.ts)、[线索读取预算](../../apps/api/test/thread-summary.test.ts)、[页面、深链接与补传](../../apps/web/src/test/moment-stream.test.tsx)。
