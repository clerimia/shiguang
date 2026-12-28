# RFC-0001：五处隔离存储域、Vault、Agent 工作区与交付生命周期

| 字段           | 值                                                                                                                      |
| :------------- | :---------------------------------------------------------------------------------------------------------------------- |
| **RFC 编号**   | `RFC-0001`                                                                                                              |
| **状态**       | Accepted                                                                                                                |
| **覆盖范围**   | `apps/api/src/durable`、`apps/api/src/agent`、`packages/shared`                                                         |
| **所属总架构** | [RFC-0000 总体架构](../ARCHITECTURE.md)                                                                                 |
| **关联 RFC**   | [RFC-0002 工具面与安全门禁](TOOLS.md) · [RFC-0003 Machine 多设备协议](MACHINE.md) · [RFC-0004 任务编排与调度](TASKS.md) |
| **更新日期**   | `2026-12-27`                                                                                                            |

> 本文关键词 **必须（MUST）**、**禁止（MUST NOT）**、**应该（SHOULD）**、**可选（MAY）** 遵循 RFC 2119 语义。

---

## 1. 摘要（Summary）

本 RFC 定义拾光在纯单人自部署（1 个主人、1 个 `UserHub DO` SQLite、1 个 R2 媒体前缀）下的**五处严格隔离存储域**：`Moment Stream`、`Memory`、`Vault`、`Agent Workspace` 与 `Artifacts`。同时规定敏感资料加密隔离红线、双形态内部工作区、不可变版本交付协议、30KB 工具输出溢写以及长会话压缩期 `Artifact Index` 契约。

---

## 2. 动机（Motivation）

在个人智能体长期运行中，如果把原始记录、背景记忆、证件/抬头、脚本草稿、超长工具日志和正式成果混在同一目录或同一张表中，会迅速产生四类系统性问题：

1. **交付台被噪音淹没**：执行过程中的临时脚本与日志混入用户交付物列表。
2. **上下文与索引污染**：高敏信息（证件号、开票抬头）或大段原始输出进入 `Memory` 与 `MEMORY.md`，在 Dreaming 或后续对话中被意外扩散。
3. **版本覆写与溯源丢失**：模型直接覆写旧文件导致历史交付不可回溯，或源电脑离线后已交付文件失效。
4. **单人自部署与 SaaS 沙箱模型错位**：拾光的 Home VPS 是长期持有的持久计算资源，而非用完即毁的临时沙箱；云端边缘层又无本地磁盘，需要为“云端暂存”与“Home 持久工作台”确立清晰分工。

---

## 3. 目标与非目标（Goals & Non-Goals）

### 目标

- 建立五处物理与权限清晰隔离的存储域及唯一归属判据。
- 在不膨胀产品层 7 个核心概念的前提下，提供独立加密的 `Vault` 敏感资料库。
- 实现“草稿间（`Agent Workspace`）与交付台（`Artifacts`）”彻底分离：只有显式原子调用 `publish_artifact` 才能进入 `Artifacts`。
- 统一 30KB 超限输出溢写与压缩期 `Artifact Index` 规则，保障长任务精度与低 Token 消耗。

### 非目标

- 跨设备点对点大文件直传协议（`transfer.put`）或断点续传。
- 将 Home VPS 抽象为自动创建/销毁的临时容器沙箱。
- 面向多租户的通用虚拟文件系统（如多用户 `storage://` 命名空间与配额计费）。

---

## 4. 详细设计（Specification）

### 4.1 五处隔离存储域矩阵

| 存储域                                 | 物理落点                                                                                                       | 访问与写入权限                                                                                         | 生命周期与职责                                                                                |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| **`Moment Stream`（第 1 层原始轨迹）** | DO SQLite `moments` / `threads` / `moment_attachments` / `tags` / `moment_tags` / `moment_fts` + R2 `moments/` | 用户录入/编辑/删除（含 `happened_at` 与 `client_event_id` 幂等）；Bot **仅限只读**检索或按用户引用读取 | 只追加不篡改（Bot 侧），第一事实源，录入绝不触发 AI                                           |
| **`Memory`（第 2/3 层长期记忆）**      | DO SQLite `memory_files` / `memory_revisions`                                                                  | 按文件与章节授权（乐观锁 + 修订历史）                                                                  | 长期保留，面向 Bot 理解用户的背景知识；非交付物、非临时中转                                   |
| **`Vault`（敏感资料库）**              | DO SQLite 加密表（HKDF + AES-256-GCM）                                                                         | 仅经延迟工具 `vault_read` / `vault_save` 受控取用                                                      | 长期加密保存，归属个人资料/安全设置，不新增顶层核心概念                                       |
| **`Agent Workspace`（内部工作区）**    | ① 云端 R2 `agent/` 前缀（带 TTL）<br>② Home VPS 持久磁盘工作台                                                 | 仅 Bot 内部使用，**禁止**暴露在用户 `Artifacts` 列表                                                   | ① 云端/MCP 超限输出溢写与任务暂存（到期自动清理）<br>② 持久工具链、仓库、缓存、脚本与命令溢写 |
| **`Artifacts`（正式交付台）**          | DO SQLite 元数据/轻文本 + R2 `artifacts/`                                                                      | 用户为主消费者；**普通写/改/删工具无权触碰**                                                           | 长期保留、不可变版本链（`v1 → v2`），仅经 `publish_artifact` 原子发布                         |

**归属判据**：

> 帮 Bot 更懂我的背景知识 → **`Memory`**；证件/抬头/联系方式等高敏资料 → **`Vault`**；脚本/中间稿/超限溢写 → **`Agent Workspace`**；交给我独立使用的快照 → **`Artifacts`**。

### 4.2 三层 `Memory` 与 `Dreaming` 写入不变量

1. **第 1 层（对 Bot 只读的原始轨迹）**：`Moment Stream` 与历史交互轨迹为第一事实源，Bot 与 Dreaming **禁止**篡改。
2. **第 2 层（主题文本记忆）**：按目录组织的纯文本/Markdown 文件，支持用户浏览、编辑、删除与外部文件导入（`MD / TXT / DOCX / PDF / 图片`，原件存 R2 并异步整理）。受保护文件包括 `PROFILE.md`（用户档案）与 `SOUL.md`（人格文件，归属设置「通用」）。
   - 所有写入**必须**携带乐观锁版本号；版本不匹配时**必须**返回 `409` 并提供最新内容，禁止静默覆盖。
   - 每次写入**必须**记录修订历史与 Diff。
3. **第 3 层（轻量常驻索引）**：`MEMORY.md` 仅作轻量索引地图随会话注入，引导 Bot 按需读取第 2 层详情。
4. **Dreaming 离线整理**：与在线增量写入**共用同一套第 2 层目录**；空闲/夜间按水位线增量回顾新 `Moment` 与近期 `Task` 结论，原地去重、合并冲突、刷新 `MEMORY.md` 并温和更新 `PROFILE.md`，**禁止**修改 `Moment` 原文与 `SOUL.md`，遇到用户近期手工修订**禁止**静默覆盖。
5. **受保护记忆**：三份核心文件禁止删除或改名；`SOUL.md` 仅主人可改。`PROFILE.md` 区分主人明确兴趣和 Bot 观察，`MEMORY.md` 为主人可纠正的长期索引。各写入路径和上下文预算见 [RFC-0007](FIRST-MEETING.md)。

### 4.3 `Vault` 独立加密敏感资料库

- **存放范围**：个人证件信息、公司开票抬头、收件地址、常用联系信息等高敏个人资料。
- **隔离红线**：
  - **禁止**写入普通 `Memory` 文件、进入常驻索引 `MEMORY.md` 或参与 Dreaming 整理；
  - **禁止**写入 `Agent Workspace` 草稿区或发布进 `Artifacts` 列表；
  - **禁止**作为环境变量或配置文件注入任何 Machine 执行节点或 MCP 服务。
- **存储实现**：落库于 `UserHub DO` SQLite，采用 HKDF 派生密钥 + AES-256-GCM 加密行存储，密钥仅留存边缘大脑侧。

### 4.4 `Agent Workspace` 双形态

1. **云端暂存区（R2 `agent/` 前缀）**：
   - 用于存放云端工具与 MCP 的超限输出溢写及任务临时暂存文件。
   - 键命名规范：
     - `agent/tool-results/<task_id>/<run_id>/<sha256>.txt`
     - `agent/staging/<task_id>/<blob_id>`
   - **必须**配置 TTL 自动清理策略（仅短期留存），且**禁止**出现在用户 `Artifacts` 列表中。
2. **Home VPS 持久工作台**：
   - 位于 `primary`（Home）节点持久目录（默认 `/opt/shiguang-machine/workspace`），长期保留克隆仓库、依赖缓存、脚手架与草稿。
   - `exec` 输出超过 30KB 时自动落盘至工作区 `.shiguang-tmp/<id>.log`。
   - 除非显式调用 `publish_artifact`，工作区任何文件都不会自动成为用户 `Artifacts`。

### 4.5 `Artifacts` 显式原子交付与不可变版本链

**发布不等于公开。** 这里的原子性指用户只能看到已完整提交的版本，不是 SQLite 与 R2 之间存在跨库事务。新交付类型、并发头校验、历史引用、访问控制与回收以 [RFC-0008](ARTIFACTS.md) 为准。

#### 三步流转

1. **生产**：Bot 在对话、任务或 Home 工作台生成内容（大结果自动溢写至 `Agent Workspace`）。
2. **显式原子发布**：调用唯一入口 `publish_artifact`（传入 `content_text`，或指定 `source_machine_id` + `source_machine_path` 由大脑经内部 RPC `read_artifact_bytes` 拉取快照固化）：
   - 轻量文本类（文档、数据、源码和自包含网页，按 RFC-0008 限额）：正文与全部元信息写入 DO SQLite；
   - 大文件/二进制类（`file`，如 PDF、图片、压缩包）：实体写入 R2 `artifacts/<artifact_id>/<blob_id>`（**必须**带 `If-None-Match: *` 防止覆盖），DO SQLite 存元信息与 R2 key；
   - **原子回滚**：若数据库提交事务失败且新写入的 R2 对象未被引用，**必须**自动清理该孤儿对象。
3. **交付与反向引用**：通过 `artifact` 卡片投递主 `Chat` 或 `Task`；后续对话或任务可按 `artifact_id` + `version` 反向引用再加工。

#### 版本与溯源契约

- **稳定 ID + 不可变修订**：修订已有产物时 `artifact_id` 保持不变，新增递增版本（`v1 → v2`）；历史版本**禁止**原地覆写或静默删除。
- **必填溯源字段**：每个修订记录 `task_id`（直接交付可空）、`run_id`、`source_machine_id`（可空）、`source_machine_path`（可空）、`mime_type`、`size_bytes` 与 `sha256`。
- **解耦源设备**：正文或二进制快照固化在 Cloudflare（DO SQLite / R2）；源设备离线、移除或清理工作区**禁止**影响历史 `Artifact` 查阅与下载。
- **完整性校验**：`read_artifact` 支持 `expected_sha256`；校验不匹配时**必须**显式报错，避免模型误信过期版本。

### 4.6 30KB 超限溢写与压缩期 `Artifact Index`

- **统一溢写阈值（30KB）**：任何工具单次输出超过 30KB 时，**禁止**将全文直接注入模型上下文：
  - 云端/MCP 工具输出溢写至 R2 `agent/tool-results/<task_id>/<run_id>/<sha256>.txt`；
  - Machine `exec` 输出溢写至目标机工作区 `.shiguang-tmp/<id>.log`；
  - 返回给模型的工具结果**必须**仅包含头尾预览、总字节数、截断标记与可读路径引用，模型按需通过增强 `read`（见 [RFC-0002](TOOLS.md) §4.4）精读命中片段。
- **压缩期 `Artifact Index`**：长会话触发 Compaction 时，摘要**必须**保留本轮涉及的 `Artifact Index`（`artifact_id`、`version`、标题/类型、关键暂存路径）与已核实事实，确保压缩后无需猜路径或重复生成。

---

## 5. 安全与一致性保证（Security & Consistency）

- **读写域隔离**：普通文件工具仅作用于执行机工作区；`memory` 仅作用于第 2/3 层记忆；`publish_artifact` 是写入 `Artifacts` 的唯一通道；`vault_*` 是访问加密敏感资料的唯一通道。
- **并发防覆盖**：`Memory` 使用乐观锁（冲突 `409`）；`Artifacts` 采用不可变版本链与 R2 `If-None-Match: *` 写入保护。
- **无残留孤儿对象**：R2 写入与 DO SQLite 事务绑定失败清理逻辑，云端 `agent/` 前缀通过 TTL 回收。

### 5.1 数据加密密钥隔离、轮换与桶外离线保管

持久化凭据（模型密钥、搜索密钥、飞书应用凭据、MCP `auth_header` 与拾光外部速记捕获凭据）的加密与用户登录鉴权严格解耦：

1. **三类密钥职责分离**：
   - `APP_PASSCODE`：单人登录口令校验；
   - `SESSION_SECRET`：仅用于 Web 会话 Cookie 的 HMAC-SHA256 签名与校验；
   - `DATA_ENCRYPTION_KEY` / `DATA_ENCRYPTION_KEY_ID` / `DATA_ENCRYPTION_KEYRING`：仅用于 DO SQLite 敏感凭据加密与历史版本/备份解密。更换 `APP_PASSCODE`、`SESSION_SECRET` 或调用 `/api/auth/logout` 撤销全部会话后，已保存的凭据仍可正常解密与使用。
2. **密文信封与密钥版本**：
   - 密文统一使用 `v2:<keyId>:<iv_b64u>:<ciphertext_b64u>` 信封格式；
   - 采用 HKDF-SHA256（`salt = "shiguang:data:v2"`，`info = "shiguang:secret:" + keyId`）派生 AES-256-GCM 密钥，并将 `v2:<keyId>` 作为 GCM AAD 绑定信封头与密文完整性。
3. **生产环境 Fail-Closed 红线**：
   - 非 `development` / `test` 环境（包括未显式设置 `APP_ENV`）缺失 `DATA_ENCRYPTION_KEY` 时，加密与读取均明确抛出 `500 CONFIG_ERROR`，**禁止**静默回退到 `SESSION_SECRET` 或 `APP_PASSCODE`；仅 `APP_ENV` 为 `development` / `test` 且显式未配置数据密钥时允许受控开发回退（标记为 `dev-session`）。
   - 密钥错误、信封篡改或密文损坏统一返回 `409 SECRET_DECRYPT_FAILED`，**禁止**静默清空、覆盖既有密文，或回退环境变量默认值掩盖解密故障。
   - 日志、错误响应与密钥状态接口（`GET /api/settings/security/keys`、`POST /api/settings/security/keys/rotate`）只暴露 `keyId` 与槽位状态，**禁止**回显明文凭据、密文或密钥材料。
4. **密钥轮换（中断可恢复与重加密校验）**：
   - 轮换前通过 `DATA_ENCRYPTION_KEY_ID` + `DATA_ENCRYPTION_KEY` 指定新主密钥，并在 `DATA_ENCRYPTION_KEYRING` 中保留旧版本密钥（例如 `{"k1":"<old-key>"}`）；
   - 执行 `POST /api/settings/security/keys/rotate`（或 `UserHub.rotateDataEncryptionKeys()`）时，逐槽位以原子事务 + CAS 重加密、立即使用新密钥单独回解校验一致后再提交，并在 `app_config.data_key_rotation_state` 持久化进度；
   - 若轮换中途进程中断，再次触发轮换会跳过已完成且通过新密钥校验的槽位并续跑剩余槽位；全部槽位提交后执行全库单密钥（仅目标 `keyId`）解密复核，确认 `remaining_key_ids` 为空后才标记 `completed` 与 `old_keys_retirable = true`。
5. **桶外离线保管（Offline Key Custody）与旧密钥退役条件**：
   - **桶外离线保管**：`DATA_ENCRYPTION_KEY` 及全部历史 `keyId -> secret` 映射**必须**保存在独立于 R2 媒体/备份存储桶和 DO SQLite 备份之外的离线密钥保管介质（如硬件安全钥匙、离线密码库或受控 KMS），**禁止**与数据库/对象存储备份存放在同一存储桶、同一备份快照或 Git 仓库中。
   - **历史备份解密**：通过 `DATA_ENCRYPTION_KEYRING` 或离线恢复工具 `decryptBackupSnapshot` / `verifyBackupSnapshotDecryptable` 按信封携带的 `keyId` 定向匹配历史密钥，在不修改线上主密钥的前提下解密历史快照。
   - **旧密钥退役条件**：某旧版 `keyId` 仅在**同时满足**以下三项条件后，才允许从生产环境 `DATA_ENCRYPTION_KEYRING` 移除并停止活跃使用：
     1. 线上最近一次轮换状态为 `status === "completed"`、`old_keys_retirable === true`，且 `remaining_key_ids` 不再包含该 `keyId`；
     2. 已在轮换完成后生成并校验过至少一份新的全量备份；
     3. 所有由该 `keyId` 加密的历史备份已超出保留期并被销毁，或该 `keyId` 已在桶外离线保管介质中归档至对应历史备份保留期结束。

### 5.2 自动加密备份与独立私有 R2 备份桶

1. **物理隔离与触发独立性**：
   - 备份写入独立的私有 R2 绑定 `BACKUP_BUCKET`，运行时强校验 `BACKUP_BUCKET` 存在且不得与主媒体桶 `MEDIA` 指向同一绑定（否则直接拒绝并报 `BACKUP_BUCKET_NOT_CONFIGURED` / `BACKUP_BUCKET_NOT_ISOLATED`）。
   - 生产定时备份通过 Cloudflare Worker `scheduled()` Cron 触发，完全独立于公开 CI 与 GitHub Actions；发布前支持显式触发 `kind: "pre_release"` 恢复点。
   - Bot 工作区（R2 `agent/` 前缀）、运行日志、`/api/media/*` 与公开 `/share/*` 路由均禁止接触 `BACKUP_BUCKET`。
2. **一致快照、增量去重与全量加密**：
   - 每次备份在单次 SQLite 事务内导出现有全部业务/运行时表（跳过 `sqlite_*` 与 FTS5 影子表），并仅采集该快照引用的持久媒体对象（`moment_attachments`、`artifact_revisions`、本地上传头像与导入原件），排除 `agent/` 临时对象。
   - 数据库快照（`snapshots/<backup_id>.db.enc`）、增量对象（`objects/<keyId>/<plaintext_sha256>.enc`，内容寻址去重）与恢复点清单（`manifests/<backup_id>.json.enc`）均使用 `DATA_ENCRYPTION_KEY` 经 HKDF-SHA256 + AES-256-GCM 独立加密，AAD 绑定 `backup:v1:<keyId>:<objectKey>`。
   - 加密清单记录 `app_version`、`business_schema_version`、`runtime_schema_version`、所需解密 `key_id` / `object_key_ids`、逐项明密文 SHA-256 校验和与 `manifest_checksum`；所有解密密钥均**严禁**写入备份桶。
3. **失败保全与幂等重试**：
   - 上传完成后必须从 `BACKUP_BUCKET` 回读、解密并逐项核验数据库快照、增量对象及清单校验和，全部通过后才记录 `verified_at` 并更新 `latest_verified_id`。
   - 缺少源对象、密钥不匹配或上传中断均标记为 `failed`（仅记录脱敏错误码），不会覆盖最近有效恢复点；同日 `daily:<YYYY-MM-DD>` 或相同 `idempotency_key` 的重试具备幂等性。
4. **7/4/3 保留策略与引用计数 GC**：
   - 仅已校验（`verified`）的恢复点参与保留，保留最近 **7 个日点、4 个周点、3 个月点** 的并集（且始终保留 `latest_verified_id`）。
   - GC 仅删除没有任何保留恢复点引用的清单、数据库快照与 `objects/*` 副本；仍被其他保留恢复点引用的共享去重副本必须保留。
5. **同账户丢失风险与操作授权红线**：
   - **同账户丢失风险（Same-Account Loss Risk）**：若 `BACKUP_BUCKET` 与线上 Worker / DO / `MEDIA` 位于同一 Cloudflare 账户，账户接管、封禁或误删操作可能同时影响主库与备份。运维应定期将已校验的加密备份快照与清单导出至**跨账户或离线存储介质**，并将解密密钥单独保存在桶外离线保管处。
   - **真实桶与计费授权**：创建真实线上私有 `BACKUP_BUCKET`、启用 Cloudflare Cron Trigger 以及执行可能产生存储/请求费用的真实备份或恢复操作，均需主人明确授权后方可进行。

---

## 6. 备选方案与取舍（Alternatives Considered）

### 与 Today 存储模型的对照取舍

| 维度           | Today（多租户 SaaS）                        | 拾光（单人自部署）                                | 取舍依据                                                            |
| :------------- | :------------------------------------------ | :------------------------------------------------ | :------------------------------------------------------------------ |
| **正式交付**   | `storage://user/`（`fileId` + `versionId`） | `Artifacts`（DO SQLite + R2 `artifacts/`）        | 同构：普通写/改/删不可碰交付区，只经显式原子发布生成不可变版本      |
| **内部工作区** | `storage://agent/` + 临时 `sandbox://`      | R2 `agent/`（TTL 溢写/暂存）+ Home VPS 持久工作台 | 拾光的 Home VPS 是长期持有的持久算力资源，不是用完即毁的临时沙箱    |
| **长期记忆**   | `/memories`                                 | 三层类文件系统 `Memory` + Dreaming                | 延续单人可读可改体验，与交付物和 `Vault` 严格隔离                   |
| **敏感资料**   | 独立 `Vault`                                | DO SQLite 加密 `Vault`                            | 防止证件/抬头污染普通记忆、草稿区或泄露至执行机                     |
| **跨机直传**   | `TodayCopy` 跨区搬运                        | 砍掉 `transfer.put` 直传协议                      | 单人场景低频且维护成本高；需持久化固化成果统一走 `publish_artifact` |

---

## 7. 验收清单与参考（Acceptance Criteria & References）

### 验收清单

- [ ] 五处存储域物理落点与权限边界互不越权；`Agent Workspace` 文件不出现在用户 `Artifacts` 列表。
- [ ] `Memory` 并发写入版本不匹配返回 `409`，修订历史完整；Dreaming 不篡改 `Moment` 与 `SOUL.md`。
- [ ] `Vault` 加密持久化，不写入普通记忆、草稿区、产出物或执行机环境。
- [ ] `publish_artifact` 生成不可变版本（`v1 → v2`）、记录 `source_machine_id` / `source_machine_path` / `sha256`；事务失败时回滚清理孤儿 R2 对象；移除源设备后历史修订仍可下载。
- [ ] `read_artifact` 传入错误 `expected_sha256` 时明确校验失败。
- [ ] 云端/MCP 与 `exec` 输出超过 30KB 时自动溢写至各自工作区路径，上下文仅留预览与引用；Compaction 后保留 `Artifact Index`。

### 参考来源

- [Today 能力架构与产物管理 · 分享原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvbzdsSll6bFc2N0JzdGIyMnpBNkVp)（2026-12-24 查阅）
- [云电脑架构解剖 · 飞书](https://mfyy1v487k.feishu.link/app/app_17mkyf5n6hd)（2026-12-24 查阅）
- [RFC-0000 总体架构](../ARCHITECTURE.md) · [RFC-0002 工具面与安全门禁](TOOLS.md) · [RFC-0003 Machine 多设备协议](MACHINE.md) · [RFC-0004 任务编排与调度](TASKS.md)
