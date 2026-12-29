# RFC-0008 · 交付（Artifact）的版本、预览与公开分享

**状态：部分实现（`web` 类型、修订快照、并发头校验、私有/版本引用、`/api/artifacts/:id/share`、`/share/:token` 与 `/artifact-preview.html` 隔离壳均已落地；公开分享默认 `PUBLIC_SHARE_ENABLED="false"` 关闭；存在已知缺口 `DEF-02`/`DEF-03` 及真机沙箱验收待完成）。** 对应[产品 Epic 5](../PRODUCT.md#epic-5交付artifacts) · [存储域](STORAGE.md) · [工具](TOOLS.md) · [任务](TASKS.md) · [实现核对 #66](https://github.com/clerimia/shiguang/issues/66)

界面统一称「交付」。一个 Artifact 有稳定 ID，每次显式发布都留下可独立使用的私有静态快照，第一稿也可以交付。继续修改只追加版本。**交给主人和公开给持链接者是两次独立操作。** 不提供 MiniApp、后台服务、持久业务状态或项目部署。

## 1. 实现基线与缺口（2026-12-27 实施前历史基线）

> 本节保留 `2026-12-27` 实施前的基线记录以便追溯。当前实现已落地 `web` 类型、每版独立元数据与 `base_version`、`expected_current_version` 并发校验、`artifact_shares` / `share_epoch` / `binding_id`、`PUBLIC_SHARE_ENABLED` 开关门禁及 `/artifact-preview.html` 沙箱；已知缺口包括：引用旧版本交付时模型上下文标题仍取主表当前头（`DEF-02`）、已受理后删除交付的同 `client_event_id` 重试未返回原回执（`DEF-03`），以及真实浏览器环境下的沙箱与云端公开分享验收。

- [发布服务](../../apps/api/src/durable/artifact-publication.ts)和[仓储](../../apps/api/src/durable/repos/artifacts.ts)已有 SQLite 事务、R2 条件写、失败查引用清理、版本下载和软删除。当前按头递增，缺少基线与并发检查。标题、类型等只在主表，来源任务可能沿用上版，按主表查任务会丢掉早期交付。
- [详情](../../apps/web/src/pages/ArtifactDetailPage.tsx)用本地状态切版。[消息卡](../../apps/web/src/components/MessageView.tsx)已有 `version`，展开和跳转却读最新。引用草稿保留版本，发送只给 ID。[UserHub](../../apps/api/src/durable/user-hub.ts)按 ID 取最新，Task 首次启动传空引用，排队补充、运行回执也未贯通版本。
- 当前只有四种类型、私有接口和基本预览。下文规定待实现的契约，包含 `web`、精确引用和独立公开入口。

## 2. 最小数据变更

沿用 Worker → 单个 `UserHub`（SQLite）及私有 R2 `MEDIA`。原 Cloudflare Artifacts 调研文档已于提交 `77a9490` 移除（当前仓库无对应文档链接，以本 RFC 与 [实现核对 #66](https://github.com/clerimia/shiguang/issues/66) 记录为准）；本方案面向私有静态快照而非 Git 文件树，无需仓库、构建服务、独立域名或公开桶。先改 [shared 契约](../../packages/shared/src/contracts.ts)，同步工具参数与 [SQLite 当前结构](../../apps/api/src/durable/schema.ts)，不建历史迁移链。

| 位置                                     | 变更                                                                                                                                                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ArtifactType`、`artifacts.type` 约束    | 保留 `document / code / data / file`，仅新增 `web`，表示 UTF-8 自包含单文件 HTML。`artifacts` 继续保存当前头 `current_version`、列表摘要与 `deleted_at`。                                                                                               |
| `artifact_revisions`、`ArtifactRevision` | 补齐每版 `title / type / language / summary`，新增 `base_version`（首版为空）。沿用唯一键 `(artifact_id, version)`、MIME、大小、SHA-256、变更说明、时间及来源字段。历史展示、下载命名和分享只读该版。                                                   |
| `PublishArtifactInput`                   | 新建省略 `artifact_id / base_version / expected_current_version`。修订三者必填，后两项分别为创作基线、开始续改时观察到的头。预期头仅用于写入校验。                                                                                                      |
| `ArtifactRef`                            | `{ artifact_id, version }`，版本为正安全整数。引用数组按二元组去重，允许同一 ID 的不同版本。Task 复用来源 JSON 列，改为 `source_artifact_refs_json`。                                                                                                   |
| 新表 `artifact_shares`                   | `artifact_id` 主键、`version`、`token_hash UNIQUE`、`binding_id`、`updated_at`，复合外键指向该修订。每份交付最多一条有效链接，`binding_id` 每次确认随机换新，撤销删行。主表另存 `share_epoch`，初始为 0，创建、更新和撤销均在事务中递增，撤销后不归零。 |

列表 `GET /api/artifacts` 保留 `type` 精确筛选，新增互斥的 `category`，服务端先分类再分页。**全部**省略筛选，**网页 / 文档 / 数据**分别对应 `web / document / data`，**图片**为 `file` 中验证通过的 PNG、JPEG、WebP、GIF，**文件**包含其余 `file` 和所有 `code`。按校验后的 MIME 归类，不凭扩展名升级为网页。

## 3. 私有发布与一致性

1. Chat 沿用 3000 字轻文本上限，长文和设备文件交给 Task。`publish_artifact` 与已鉴权 `POST /api/artifacts` 共用同一发布服务。普通回答、附件、简报、记忆、草稿、脚本和日志不自动入列，Vault 禁止交付。新建由服务端分配 ID，同名不合并。
2. `content_text` 与 `source_machine_path` 严格二选一。设备来源按 [RFC-0006 主人绑定范围](MACHINE-ONBOARDING.md) 校验实际 `source_machine_id`，经内部 `read_artifact_bytes` 读取工作区快照，校验字节数、摘要、编码及大小上限。每版记录本次 `task_id / run_id / source_machine_id / source_machine_path`，无来源填空，不继承旧值。源设备离线、移除或任务归档均不影响读取。
3. 事务外准备字节。文本含 `web` 存 `content_text`，保留 shared 的 100 万字符限制，另限 UTF-8 正文 ≤1 MiB，给 SQLite 单行元数据留余量。超限可显式改交 `file`，不截断。`file` 含二进制先以 `If-None-Match: *` 写 `artifacts/<id>/<随机 blob_id>`，仅存 `r2_key`。设备拉取沿用 10 MiB 上限。**SQLite 提交是唯一可见点**。同一事务内新建 v1，或检查原件未删除、基线属于该 ID、头等于预期值，再插入 `当前头 + 1` 并更新主表。指定 ID 或基线不存在返回 `404`，不得转为新建。
4. 续改请求进入队列前冻结创作基线和观察到的头，持久化在该次运行输入中；恢复和出队不得重取头来改写预期值。例如读 v1 时头为 v2，传 `base_version=1, expected_current_version=2`，成功追加 v3，来源指向 v1。若已有人抢先写出 v3，返回 `409` 和实际头，重新核对后再提交，禁止静默改基线或自动重试。
5. 冲突或提交异常只清理本次上传且查实无引用的对象。提交回执丢失、归属不明时保留待复核。提交后才发 `artifact.published` 和对应版本卡片，通知失败不回滚、不重发写操作，重连重新查询。读工具 `read_artifact` 按指定版本读取，补齐 `expected_sha256` 不匹配时报错。

## 4. 从页面到 Chat、Task 的精确引用

- 私人页 `/artifacts/:id` 跟随最新，`?v=N` 固定版本，即便 N 恰为当前头。只接受单个十进制正安全整数。沿用 `GET /api/artifacts/:id` 取头与历史，`GET /api/artifacts/:id/versions/:version` 取固定版，追加 `/download` 下载。非法值 `400`，缺失或已删 `404`，均不回退。查询键区分最新与 `(id, version)`，切版写 URL，实时刷新不得移动固定引用。
- 桌面默认左聊右看，可放大或新页打开。移动端由顶栏、卡片或任务进入全屏，返回恢复来源位置和草稿。复制私人链接、新页、下载、引用和分享都锁定已加载的所见版本。引用只填输入框，用户发送后才生效。
- `POST /api/chat/send` 使用 `artifact_refs`。从草稿合并、发送、输入记录、历史 `referenced_artifact_refs`、文本来源 `source_artifact_refs` 到模型上下文和压缩索引都保留二元组。预发布统一替换旧 ID 数组，不提供把缺失版本解析为最新版的兼容分支。逐项校验，失效时整次发送失败并保留草稿，不能静默过滤。
- `POST /api/tasks`、`POST /api/tasks/:id/reply` 接收 `source_artifact_refs`，`task_start / task_update` 接收 `prior_artifact_refs`。创建、排队补充、启动、运行中追加和续聊均持久传递并按版取材。输出按修订的 `task_id / run_id` 查询，`TaskRun.artifact_refs`、回执 `published_artifact_refs` 保留每次交付。`TaskDetail.artifacts` 改用修订摘要，`task_get` 同步，输入引用不算输出。
- 复用 `artifact` 消息块的 `version`，任务状态块指向交付时带 `artifact_ref`。卡片展开、通知、历史消息与任务结果统一链接 `?v=N`，读取该版标题、内容和来源。

## 5. 主人确认与匿名读取

**管理面**使用 `/api/artifacts/:id/share`。限定主人 Web 会话 Cookie，写操作严格校验同源 `Origin` 和 CSRF 防护，拒绝仅凭 Bearer、Machine 或工具身份操作。聊天只能打开私人版本的确认界面。界面明确展示版本、公开内容、可下载的原件及 HTML 内嵌源码可被保存，主人点击确认才发请求。Bot 无分享工具，不接收 token、链接或管理凭据。

| 方法                                     | 语义                                                                                                                                                                              |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`                                    | 返回 `{ share_epoch, share: null 或 { version, binding_id, updated_at } }`，不签发链接。                                                                                          |
| `POST { version, expected_share_epoch }` | 确认首次公开。生成 32 字节安全随机数，编码为 base64url，库内仅存 SHA-256，原链接 `/share/:token` 只在创建成功时返回主人。已有绑定或授权代次过期返回 `409`，不能自动刷新代次重试。 |
| `PUT { version, binding_id }`            | 主人再次确认目标版本，条件更新绑定，保留 token，换新 `binding_id`。私下追加版本不触发此操作。                                                                                     |
| `DELETE`                                 | 以 `If-Match` 携带当前 `binding_id` 撤销。再次公开生成全新 token。                                                                                                                |

创建、换版在同一 SQLite 事务内检查原件存活及目标版本归属后写入。更新或撤销遇旧绑定返回 `409`，不得复活旧链。原链接只显示一次，丢失时明确提示先撤销再重新分享；首次创建响应丢失时先查状态，禁止盲目补发。首版不做自动跟随、口令、过期、访问统计或多租户。

`DELETE /api/artifacts/:id` 在软删除事务内一并撤销分享，立即阻断所有读写。复用 DO alarm 分批回收已删交付的独占对象，删除成功后清理修订，失败保留键重试。扫描 `artifacts/` 孤儿时跳过在途上传和近期对象，删除前复查无修订引用。禁止通用 `/api/media/:key` 直接读取交付对象。

**公开面**只开放 `GET /share/:token` 独立只读页和 `GET /share/:token/download/:binding_id` 原件。后者的绑定标识只防止旧页面误下载换版后的内容，不能选版。每次请求均由 Worker 将 token 摘要交 DO，联查有效绑定、未删原件及唯一修订，随后按服务端记录读取私有字节。忽略登录身份，拒绝版本、路径和对象键覆盖。无效、过期绑定、撤销、已删或缺件统一 `404`，不回显请求路径。撤销后新请求立即失效，无法收回已传输或保存的副本。

- 公开页仅投影所选版本的标题、版本号、展示类型、安全 MIME、大小和内容或受控下载地址。用独立白名单构造响应，嵌入页面的数据必须安全编码。禁止透出私有详情、导航、历史、来源、摘要、内部 ID、路径、R2 key、聊天、任务或设备信息。无公开列表、通用媒体代理或预签名旁路。
- 在 [Worker 入口](../../apps/api/src/index.ts) 与静态资产 `run_worker_first` 明确分流 `/share/*`，Vite 同步代理。由 Hono 返回独立页面，先于 SPA 回退，不加载登录、bootstrap 或 WSS，不放宽 `/api/*`。保留 `/stream/share-target` 和一刻本地分享，Moment、线索及附件永不签发公链。
- 分享管理、公开页、下载及错误响应均 `Cache-Control: private, no-store`，绕开 CDN、Cache API 与 Service Worker 缓存。设置 `Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`、`nosniff`，禁第三方分析。应用、代理、异常和平台调用日志屏蔽完整 URL、token 与响应体，无法脱敏的请求日志关闭。链接不进模型、Outbox、推送或实时事件。

## 6. 共用预览边界

- 文档禁原始 HTML 与远程资源，数据按文本单元格渲染，源码转义后可复制，验证通过的位图才可显示。ZIP、需构建的工程、SVG、未知或不安全格式仅下载，禁止解包、构建或执行。下载使用安全文件名、`Content-Disposition: attachment` 和 `nosniff`，主动内容强制 `application/octet-stream`。
- 仅 `web` 可交互。私有、公开和放大视图共用固定静态预览壳 `/artifact-preview.html`，由静态资产提供，不经过带 `X-Frame-Options: DENY` 的 API。壳使用 `sandbox="allow-scripts"` 和 `referrerpolicy="no-referrer"`，地址不含 token，避免 `srcdoc` 继承分享页地址。壳只从父窗口接收一次所选 HTML 字节，在同样沙箱的内层 `iframe srcdoc` 展示。两层保持不透明源，不开同源、表单、弹窗、顶层导航、下载或宿主能力桥。禁止在应用 DOM 或顶层页面执行原件。
- 壳以 CSP 限制子帧外部导航，正文前固定 `default-src 'none'`，仅允许内联脚本、样式及 `data:` 位图和字体，显式 `connect-src 'none'`、`base-uri 'none'`、`form-action 'none'`。不传凭据或私有上下文。无法阻断外连、跳转或重定向时只显示转义源码或下载。

**放行顺序**：先验私有快照和引用，再验匿名读、撤销及缓存，最后单独验脚本沙箱。预览壳须验证父窗口身份与预期宿主来源，单次加载使用新帧，拒绝外部窗口发来的内容，宿主不处理子页面请求。以真实浏览器与本地请求记录核查脚本、图片、表单、子帧和导航等通道，不能只检查 CSP 字符串。隔离未通过时禁止运行 HTML，展示源码或下载；匿名边界未通过时不开放 `/share`。

## 7. 验收

- [ ] 从空库及重复初始化通过。四种旧类型与 `web` 正确分类，设备移除仍能下载。注入 R2 冲突、事务失败、回执丢失与广播失败，无假成功卡、误删或覆盖。
- [ ] v1 交付后改标题、类型和任务生成 v2，旧卡、刷新、下载、Chat、排队及续聊 Task 仍读 v1。基于 v1 追加 v3，两个相同预期头的并发修订仅一个成功。桌面双栏、放大、新页及移动返回均保留所选版本与草稿。
- [ ] 未确认无公链。并发创建两次，首次成功再撤销后才到达的旧 POST 必须失败，链接不能复活。匿名读 v1，私下 v2 不外泄，确认更新后同链接只见 v2，旧下载、撤销及删除后重取失败。验证跨站写入、越版、日志与缓存泄露均被阻止，一刻分享仍全程本地。
- [ ] 自包含交互图可操作，恶意 HTML 无法读宿主、外连、跳转或调用 API。伪造 MIME、SVG、ZIP 不执行，公开投影无内部字段。
