# Bot、Memory 与日常节律业务链路审计（Issue #54）

- **审计对象**：`clerimia/shiguang`（父工单 #51 · Phase 0）
- **基线提交**：`77a9490`（分支 `feat/spec-19-launch-readiness`）
- **审计范围**：初见（First Meeting）、人格/画像/记忆索引/模型配置、多入口记忆读写与保护、导入任务重启恢复、Dreaming 增量整理、早晚简报与陪伴日记
- **证据分级说明**：
  - `[实测]`：本次审计直接执行的定向 Vitest 测试、命令输出或代码查询结果
  - `[静态判断]`：基于源码逐行阅读推导的行为与风险
  - `[未验证推测]`：需真机/浏览器端到端或线上环境验证的假设
- **脱敏声明**：本文全部样本均使用合成数据（如 `小满`、`阿澈`、`notes/source.md`、零值 UUID），不含任何真实密钥、个人数据或本机敏感路径。

---

## 0. 执行摘要与核心发现

整体而言，RFC-0007 规划的核心契约（独立 `/welcome` 路由、严格 Zod 契约、单次欢迎领取、三份核心记忆权限隔离、`memory_import` 重启恢复、`publishBriefing` 事件与通知解耦、生产禁 Mock）**大部分已落地实现**，但 [FIRST-MEETING.md](../arch/FIRST-MEETING.md) 文档头仍标注「待实现」，存在明显文档滞后。

### 本次定向验证汇总 `[实测]`

未运行 `pnpm build`（由基线审计工单负责）。本次直接执行以下定向测试：

- `@shiguang/api`（11 文件批跑）：`11 passed (11), 159 passed (159), 40.33s`
  - `test/first-meeting.test.ts` (6)、`test/memory-ownership.test.ts` (86)、`test/memory-mutations.test.ts` (5)、`test/memory-import.test.ts` (3)、`test/import-recovery.test.ts` (5)、`test/dreaming-batch.test.ts` (1)、`test/briefing-publication.test.ts` (6)、`test/model-availability.test.ts` (7)、`test/scheduler-availability.test.ts` (31)、`test/avatar.test.ts` (5)、`test/model-guard.test.ts` (4)
- `@shiguang/api`（扩展测试）：`1 passed (1), 5 passed (5), 7.58s`
  - `test/memory-moment-extension.test.ts` (5)
- `@shiguang/web`（5 文件批跑）：`5 passed (5), 38 passed (38), 6.72s`
  - `src/test/welcome.test.tsx` (8)、`src/test/briefing-page.test.tsx` (6)、`src/test/memory-delete.test.tsx` (9)、`src/test/notifications.test.tsx` (8)、`src/test/ws-frame-router.test.ts` (7)
- **合计**：`17 个测试文件 / 202 条测试全部通过`

### 最关键的 8 项发现

1. **P1 · 重进初见（review 模式）切换预设头像无法保存** `[静态判断]`：`WelcomePage.tsx:690-691` 选预设头像时将 `avatarUrl` 置为 `null`，而 `review` 模式提交（`WelcomePage.tsx:531-536`）仅在 `draft.avatarUrl` 非空时传 `avatar_url`，导致静默丢弃修改。
2. **P1 · `Vault` 加密资料库尚未实现** `[实测]`（全仓检索 `apps/api/src`、`apps/web/src`、`packages/shared/src` 仅命中 `memory.ts:79` 与 `MemoriesPage.tsx:46` 的 `vault/` 路径拦截）：无 SQLite 加密表、无 `vault_read`/`vault_save` 工具、无路由与 UI，与 [PRODUCT.md](../PRODUCT.md) US-14 / [STORAGE.md](../arch/STORAGE.md) §4.3 存在整块能力差距。
3. **P2 · `markTaskRunCallbackDelivered` 会抬高 `task_runs.updated_at`，可能让 Dreaming 重复读取同一任务结论** `[静态判断]`：`repos/tasks.ts:900` 执行 `updated_at = MAX(updated_at, ?)`，而 `repos/dreaming.ts:105-110` 以 `r.updated_at` 作为游标水位。
4. **P2 · 简报与日记读取窗口未按目标日期过滤，且原样注入 `MEMORY.md` 注释** `[静态判断]`：`user-hub.ts:3340-3347`（简报）取最新 25 条 Moment、全部 `one_off` / `routine` 任务；`user-hub.ts:3440-3454`（日记）取最新 30 条 Moment 与仅 `web` 端消息（忽略 `feishu`），且 `chatOutboxMessages` 传入后未被消费；两者均未走 `readMemoryContext(db, "briefing")`，导致 `<!-- shiguang source: ... -->` 未剥离即参与截断。
5. **P2 · 简报在线判定抑制多端离线推送** `[静态判断]`：`user-hub.ts:3371` 在 `online === true`（任意 WS 客户端连接）时跳过 `sendBriefingPush`；若桌面端标签页处于未授权通知状态或另一台手机订阅了离线推送，该条简报提醒会永久丢失（`app_config["briefing:<date>:<period>"]` 已占标）。
6. **P2 · 晚间简报页不渲染陪伴日记入口，且日记无乐观锁/重新生成按钮** `[实测]`+`[静态判断]`：`briefing-page.test.tsx:186` 显式断言 `without rendering diary section`（`BriefingPage.tsx:224-289` 确实无日记衔接），与 `PRODUCT.md` US-16 不一致；`repos/daily.ts:212` `updateDiary` 无 `expected_version` 与修订表，`DiaryDetailPage.tsx` 无重新生成按钮。
7. **P3 · Dreaming 提示词与实际工具约束轻微漂移 + 分叉来源固定为 `web`** `[静态判断]`：`dreaming.ts:75` 与 `prompts.ts:139,164` 仍写「温和增补正文」，而 `memory_write` 已强约束 `PROFILE.md` 只能 `append={section:"Bot 观察", text}`；`startDreaming`（`user-hub.ts:3203`）仅分叉自 `ensureChannelRoot("web")`，不读取 `feishu` 根会话上下文。
8. **P3 · `PUT /api/settings/general` 非原子、`organizeImport` 未显式 `assertOperating()`、遗留代码未清** `[静态判断]`：`routes/settings.ts:387-413` 串联最多 3 次独立 RPC；`user-hub.ts:3051` 缺少顶部冻结检查；`repos/memory.ts:194` `hasPersonalMemory` 已无引用；`notifications.ts:31,68` / `ws-frame-router.ts:40` / `MessageView.tsx:247,614` 仍保留旧 `type: "briefing"` Outbox 兼容分支。

---

## 1. 初见链路（完成 / 跳过 / 重进）与模型可用性审计

### 1.1 路由、状态机与契约链路

| 环节       | UI 入口                                                                                                                                                                               | 共享契约                                                                                                       | 持久化落点                                                                                                                                                                                                           | 读取与派生                                                                                                   |
| :--------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------- |
| 准入与守卫 | `App.tsx:338`（`/welcome` 在 `AppLayout` 外）；`Layout.tsx:296-319`（`bootstrap.isPending` 显示 Splash，`401` 跳 `/login`，失败留 `BootError`，`needs_onboarding` 重定向 `/welcome`） | `bootstrapSchema`（`contracts.ts:234-245`）强制校验 `needs_onboarding === (onboarding_status === "pending")`   | `schema.ts:154-156` 初始化 `app_config.onboarding_status = '"pending"'`                                                                                                                                              | `first-meeting.ts:27-38` `onboardingStatus()` 通过 `getSetting` JSON 解包读取（`repos/settings.ts:155-166`） |
| 首次完成   | `WelcomePage.tsx:516-547` 提交 `action: "complete"`                                                                                                                                   | `onboardingCompleteSchema`（`contracts.ts:222-231`）使用 `z.strictObject` 拒绝多余字段与旧字段                 | `first-meeting.ts:53-75` 单事务写入：`PROFILE.md`（若 `initialize`）、`bot_profile`（`owner_display_name`, `name`, `avatar_url`）、`onboarding_status = 'completed'`、`welcome_decision = 'claimed' \| 'suppressed'` | `user-hub.ts:1092-1103` `bootstrap()` 事务内读取并回返                                                       |
| 整段跳过   | `WelcomePage.tsx:555-566` 提交 `action: "skip"`                                                                                                                                       | `z.strictObject({ action: z.literal("skip") })`                                                                | `first-meeting.ts:56-60` 仅落 `onboarding_status = 'skipped'` 与 `welcome_decision = 'suppressed'`，不触碰 `PROFILE.md` 与头像                                                                                       | `[实测]` `first-meeting.test.ts:99`                                                                          |
| 设置重进   | `GeneralSettings.tsx:199` 跳转 `/welcome?mode=review`；`WelcomePage.tsx:452,512-514` 放行终态访问                                                                                     | 改走 `PUT /api/settings/general`（`settings.ts:116-127, 387-413`），**不调用** `POST /api/onboarding/complete` | `owner_display_name`、`bot_name`、`avatar_url` 走 `saveOwnerPreferences`/`saveBot`；`PROFILE.md` 为只读并外链 `/memories?path=PROFILE.md`（`WelcomePage.tsx:392,402-409`）                                           | `[实测]` `welcome.test.tsx:241` 验证重进不会提交 `onboarding skip`                                           |

**缺陷记录（初见重进预设头像）** `[静态判断]`：

- `WelcomePage.tsx:501-507` 初始化已有头像时把 `avatar` 设为 `{ kind: "upload", id: bootstrap.data.bot.avatar_url }`，同时保留 `avatarUrl = bootstrap.data.bot.avatar_url`。
- 但用户在 review 模式重新点击预设头像时（`WelcomePage.tsx:690-691`），组件设置 `avatar = { kind: "preset", id: String(id) }` 并将 `avatarUrl` 清为 `null`。
- 提交时（`WelcomePage.tsx:531-536`）：
  ```ts
  await api.updateGeneralSettings({
    owner_display_name: input.user_display_name,
    bot_name: input.bot_name,
    ...(draft.avatarUrl ? { avatar_url: draft.avatarUrl } : {}),
  });
  ```
  未将 `{ kind: "preset", id }` 映射为 `avatar://preset/${id}`，导致切换预设头像被静默丢弃。

### 1.2 人格、画像、记忆索引与模型配置的持久化与读取路径

- **`SOUL.md`（人格）**：
  - 种子：`schema.ts:164` 空库种入 `DEFAULT_SOUL_MD`（`packages/shared/src/profile.ts:3-29`），`is_core = 1, updated_by = 'system'`。
  - 写入：仅设置页 `GeneralSettings.tsx:216-288` → `PUT /api/settings/soul`（`settings.ts:371-383`）→ `user-hub.ts:3129` → `saveSoulByUser`（`repos/memory.ts:502-503`）。
  - 读取：Chat 经 `getSystemMemory`（`user-hub.ts:5018-5032`）→ `readMemoryContext(db, "chat")`（`repos/memory.ts:323-337`，按 `limitContext(..., 3500)` 裁剪并剥离注释）；简报不读 `SOUL.md`。
  - 缺失保护：`ensureSoulFile`（`repos/memory.ts:340-355`）在存在历史修订时拒绝重新种入初始模板（`[实测]` `memory-ownership.test.ts:498`）。
- **`PROFILE.md`（个人画像）**：
  - 种子：`schema.ts:162` 种入 `DEFAULT_PROFILE_MD`（三节：`## 自我介绍` / `## 明确兴趣` / `## Bot 观察`）。
  - 解析单一事实源：`packages/shared/src/profile.ts:121-128` `parseProfileMarkdown` + `services/profile.ts:5-11` `readProfile`。
  - 兴趣唯一来源：`## 明确兴趣` 列表（去重、1–40 字、最多 8 项，围栏代码和 `<!-- shiguang source: ... -->` 不参与解析）。旧字段 `focus_areas` 与 `quiet_mode` 已从运行时移除（`[实测]` `contracts.test.ts:159` 拒绝旧字段）。
  - 上下文预算：`formatProfileContext`（`packages/shared/src/profile.ts:158-179`）总上限 `1500` Unicode 码点，优先级：全部明确兴趣 → 自我介绍 → Bot 观察；只裁剪注入内容，不截断存档。
- **`MEMORY.md`（记忆索引）**：
  - 种子：`schema.ts:163` 种入 `DEFAULT_MEMORY_MD`（三节：`## 长期决定` / `## 共同经历` / `## 主题指针`）。
  - 读取差异：Chat 走 `readMemoryContext(db, "chat")` 剥离注释并限制 `4500` 字符；**简报与日记绕过 `readMemoryContext`**，直接取 `getMemoryFile(MEMORY_INDEX_PATH)?.content_md` 后截断（`user-hub.ts:3346,3454`）。
- **欢迎消息原子性与幂等** `[实测]`+`[静态判断]`：
  - `first-meeting.ts:74-103` 在事务内决定 `welcome_decision = 'claimed' | 'suppressed'`，事务外短时无工具调用（`tools: []`、`maxTokens: 180`、`user-hub.ts:1169`）。
  - 写入前复查 `PROFILE.md` 版本、`SOUL.md` 版本、`bot.updated_at`、模型配置修订和 `hasStartedSession`（`first-meeting.ts:79-85`），超时阈值 `15_000ms`（`first-meeting.ts:89`），使用唯一 `run_answer_id = 'onboarding:welcome'` 幂等写 `chat:web`。
  - 失败/被逐出不补发、不重试（`first-meeting.ts:100-102`）。

### 1.3 模型配置、缺失/故障实际行为与 Mock 回退对比

| 维度             | 当前代码实际行为                                                                                                                                                                                                   | 上线目标（RFC-0007）                                               | 证据                                                                                                                    |
| :--------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------- |
| Mock 启用门禁    | **仅** `APP_ENV === "development" && LLM_PROVIDER === "mock"` 允许 Mock；未设 `APP_ENV`、`test` 或生产环境均抛 `ModelError("not_configured")`                                                                      | 仅显式开发或测试环境可启用 Mock；生产禁止隐式、显式与失败回退 Mock | `[静态判断]` `pi-providers.ts:1363-1364`、`daily.ts:24-27`；`[实测]` `model-availability.test.ts:56`                    |
| 持久化 Mock 拒绝 | `resolveRuntimeModel` 在非开发环境显式 `provider: "mock"` 持久化时直接 `400 badRequest("仅开发环境可用模拟模型")`；存量配置若为 mock 则强制降级为未配置 `openai`                                                   | 同左                                                               | `[静态判断]` `model-runtime.ts:199-203`                                                                                 |
| 真实可用性状态   | `availability = unconfigured \| unverified \| ready \| blocked`，配置指纹绑定 `provider + baseUrl + key + [fast,balanced,deep] + thinking`，草稿测试不污染已生效状态                                               | 同左                                                               | `[静态判断]` `model-availability.ts:118-160`、`model-runtime.ts:276-305`；`[实测]` `model-availability.test.ts:129,267` |
| 错误分类与退避   | 区分 `insufficient_balance` / `auth_failed` / `invalid_model` / `daily_limit` / `rate_limited` / `unavailable`，不会仅凭 HTTP 429 判定限流，保留 `retry_after`                                                     | 同左                                                               | `[静态判断]` `model-availability.ts:39-91`；`[实测]` `model-availability.test.ts:89,303`                                |
| 调度侧无模型处理 | 需人工修复类（`unconfigured`/`unverified`/`auth_failed`/`invalid_model`/`insufficient_balance`）在 Timer 与 Claim 阶段**直接 `skipped`** 并清理待消费队列；临时故障/限流/日预算按 `retryAt` 退避，不触发无意义轮询 | 无积压、不重放已失败或跳过尝试、不影响审批到期                     | `[静态判断]` `task-scheduler.ts:50-75,180-270`；`[实测]` `scheduler-availability.test.ts:117,269,330,457`               |
| 简报与日记遇错   | `generateDailyBriefing` / `generateCompanionDiary` 均抛 `ModelError`（不回退合成 Mock）；失败保留旧版本                                                                                                            | 同左                                                               | `[静态判断]` `daily.ts:552-558,600-607`；`[实测]` `model-availability.test.ts:228`                                      |
| 初见欢迎遇 Mock  | `completeOnboarding` 显式要求 `view.provider !== "mock" && view.availability === "ready"`，即使开发环境使用 Mock 也不发欢迎                                                                                        | 仅真实可用模型发欢迎                                               | `[静态判断]` `user-hub.ts:1151-1154`                                                                                    |

> **细微语义差异**：代码实际比 RFC-0007 更严格——`isMockEnv` 不放行 `APP_ENV === "test"`，只放行 `APP_ENV === "development"`。

---

## 2. 多入口记忆读写、修订、删除与权限保护矩阵

### 2.1 四类调用方 × 文件域权限矩阵

| 目标路径 / 域        | 主人手动（HTTP / 设置页）                                                                                                                    | 普通 Bot（`agent`）                                                                                                                         | 导入整理（`import`）                                                                                               | 后台 Dreaming（`dreaming`）                                                                                             |
| :------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------- |
| **`SOUL.md`**        | 仅 `PUT /api/settings/soul` 可带版本保存（`settings.ts:371`）；通用 `PUT /api/memories/file` 拒绝（`memory.ts:76`）；禁删禁改名              | 拒绝写/删（`memory.ts:76,665` + `memory-moment.ts:333`）                                                                                    | 拒绝（不在白名单且 `assertWritablePath` 拦）                                                                       | 拒绝（`memory-moment.ts:231,333` + `memory.ts:76`）                                                                     |
| **`PROFILE.md`**     | 可带版本整篇保存（`validateCoreMarkdown` 校验三节完整性与兴趣规范）；禁删禁改名                                                              | **仅限 `append={section:"Bot 观察", text}`**，须先 `memory_read` 取基线且带可追溯 `sourceRunId`；禁整篇覆盖、禁改其他节、禁恢复主人已删内容 | **禁止**（`memory-moment.ts:222`；`memory.ts:614` 对 `pending` 期额外拒绝）                                        | 同 `agent`（仅 `append` 到 `Bot 观察`）；`pending` 期拒绝（`memory.ts:611-616`）                                        |
| **`MEMORY.md`**      | 可带版本整篇保存（从「记忆索引」入口进入）；禁删禁改名                                                                                       | **仅限 `append`** 到已有三节之一，须先 `memory_read`；禁整篇覆盖                                                                            | **禁止**（`memory-moment.ts:222`）                                                                                 | 同 `agent`（仅 `append` 到已有三节）                                                                                    |
| **普通主题笔记**     | 只能在已有文件夹新建（`expected_version === 0` 强校验 `assertManualCreationPath`，`memory.ts:88-102,510,597`）；改/删均需 `expected_version` | 可写（覆盖主人修订的文件必须先读基线，`memory.ts:606`）；**无 `memory_delete` 工具**（`TOOL_SETS.channel_root` / `task`）                   | 可读取原笔记并写独立新笔记；**禁止覆盖原笔记 `meta.importPath`**（`memory-moment.ts:226-229`）；无 `memory_delete` | 可读写与删除过时普通文件（`TOOL_SETS.dreaming` 含 `memory_delete`，`profile.ts:96-103`）；修改/删除既有文件均需版本基线 |
| **`instructions/*`** | 允许主人保存（`memory.ts:80`）                                                                                                               | 拒绝（`memory.ts:80`）                                                                                                                      | 拒绝                                                                                                               | 拒绝                                                                                                                    |
| **`vault/*`**        | 拒绝写入记忆库（`memory.ts:79`、`MemoriesPage.tsx:46`）                                                                                      | 拒绝                                                                                                                                        | 拒绝                                                                                                               | 拒绝                                                                                                                    |
| **原始 `Moment`**    | 拾光入口完整增删改查                                                                                                                         | **仅 `moment_search` 只读**                                                                                                                 | **无 `moment_search` 工具**（不在 `MEMORY_IMPORT_TOOL_NAMES`）                                                     | **仅 `moment_search` 只读**（通过 `readDreamingBatch` 注入）                                                            |

### 2.2 可信上下文来源与授权判定点

| 判定维度                       | 可信来源（服务端构造，不采信模型参数）                                                                                                                                                              | 代码落点                                                                    |
| :----------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| 调用身份 `actor`               | 固定映射：HTTP 保存固定 `"user"`；工具按 `meta.source === "memory_import"` → `"import"`、`meta.kind === "dreaming"` → `"dreaming"`、其余 → `"agent"`                                                | `repos/memory.ts:588-608`、`memory-moment.ts:256-263`                       |
| 来源追溯 `sourceRunId`         | 来自 `ShiguangSessionMetaDoc` 的 `meta.runId \|\| meta.sessionId`；追加核心记忆强制拒绝含空白/控制符/`<>` 的伪造来源                                                                                | `memory-moment.ts:262`、`memory.ts:622-625`                                 |
| 初见状态 `firstMeetingPending` | 事务内实时读取 `onboardingStatus(tx) === "pending"`                                                                                                                                                 | `user-hub.ts:5117`                                                          |
| 工具白名单                     | `resolveAgentConfig`（`user-hub.ts:978`）+ `startWorkerConversation`（`user-hub.ts:2245` `filterToolsForMemoryImport`）+ `beforeTool` Hook（`memory-moment.ts:455`、`capabilities.ts:270`）三重拦截 | 三层防线                                                                    |
| 数据库兜底                     | SQLite `BEFORE DELETE` 与 `BEFORE UPDATE OF path` 触发器拦截 `is_core = 1` 删除与改名                                                                                                               | `migrations.ts:356-361`                                                     |
| 修订历史防复活                 | `wasRemovedByOwner` 查询**全量** `memory_revisions`（不受展示接口 `LIMIT 10` 截断），用 `NFKC + 去转义 + 单行归一化` 拦截主人删掉的条目被再次追加                                                   | `repos/memory.ts:367,546-555,628`、`packages/shared/src/profile.ts:207-220` |

### 2.3 数据归属摘要

- `bot_profile`（`id = 1`）：`owner_display_name`、`font_scale`、`name`、`avatar_url`、`briefing_time`、`evening_briefing_time`、`timezone`
- `app_config`：`onboarding_status`、`welcome_decision`、`model_config`（含加密密钥与 `verification` 指纹）、`model_outage_state`、`dreaming_progress`、`briefing_preference`、`evening_briefing_preference`、`briefing:<YYYY-MM-DD>:<period>` 去重标记
- `memory_files` / `memory_folders` / `memory_revisions` / `memory_references` / `memory_fts`：第 2/3 层记忆、全量修订与引用审计
- `daily_briefings`（主键 `(date, period)`）/ `companion_diaries`（主键 `date`）

---

## 3. 合成样本核对与导入任务重启恢复审查

### 3.1 关键保护语义核对

| 场景（合成样本）                                                                                                          | 预期语义                                                                   | 实际证据                                                                                           |
| :------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| **手动修改保护**：主人在 `PROFILE.md` 将观察「偏好晚间散步」删除后，Bot/Dreaming 再次尝试 `append` 该句（或等价转义文本） | 拒绝恢复，保持主人修订                                                     | `[实测]` `memory-ownership.test.ts:528,586`（`wasRemovedByOwner` + `removedCoreEntry` 全历史比对） |
| **并发旧写冲突**：主人与后台同时基于 `v2` 编辑 `MEMORY.md`，主人先存成 `v3`，后台随后提交 `expected_version: 2`           | 后台写入返回 `conflict` 附最新文件，不覆盖正文、来源、修订与 FTS           | `[实测]` `memory-ownership.test.ts:433`、`memory-mutations.test.ts:94`                             |
| **历史追溯与回溯**：主人将 `MEMORY.md` 回溯到 `v1` 内容                                                                   | 不直接覆盖历史行；以最新 `expected_version` 追加新修订版本                 | `[实测]` `memory-ownership.test.ts:231`、`memory-delete.test.tsx:171`                              |
| **明确清除内容**：主人将 `PROFILE.md` 中 `## 明确兴趣` 清空保存                                                           | 下一版 Chat 与早晚简报均读取到 `interests: []`，不会从历史/自介/观察回填   | `[实测]` `memory-ownership.test.ts:231`、`memory-mutations.test.ts:36`                             |
| **失效/伪造导入引用**：原件从 R2 删除、原笔记链接被替换、或笔记路径不匹配                                                 | 启动整理任务前拒绝，绝不放宽为普通任务工具集                               | `[实测]` `import-recovery.test.ts:100` 及 DO 重启拒启测试                                          |
| **初见并发版本冲突**：用户停留在预览页期间 `PROFILE.md` 被外部修改                                                        | 整笔初见事务回滚，返回 `409 VERSION_CONFLICT` 与 `latest_profile`          | `[实测]` `first-meeting.test.ts:146`                                                               |
| **事务原子性**：写入记忆修订表失败                                                                                        | 正文、版本号、来源注释与 FTS 全部回滚                                      | `[实测]` `memory-ownership.test.ts:513`                                                            |
| **删除保护与版本校验**：HTTP `DELETE /api/memories/file` 缺失/非法/过期 `expected_version` 或删除核心文件                 | 分别返回 `400 BAD_REQUEST` / `400 PROTECTED_FILE` / `409 VERSION_CONFLICT` | `[实测]` `memory-mutations.test.ts:202`                                                            |
| **重复标题与空字符注入**：初见自介含 `\0`，或兴趣含换行/HTML/Markdown 标题                                                | 拒绝写入或纯文本转义                                                       | `[实测]` `memory-ownership.test.ts:118,452,603`                                                    |

### 3.2 导入任务（`memory_import`）重启后恢复审查

**链路追踪**：

1. 上传解析（`routes/memories.ts:25-72` + `services/memory-import.ts`）：校验 10MB 与扩展名/魔数（DOCX 限制 `word/document.xml <= 4MB` 且禁 `doctype`；PDF 限制 `<= 100` 页；图片校验 JPEG/PNG/GIF/WEBP 文件头；正文 `<= 180_000` 字符）。原件先入 R2 `media/owner/imports/<uuid>.<ext>`，失败立即 `MEDIA.delete(key)` 回滚。
2. 原笔记落库（`user-hub.ts:3013-3049`）：写入 `${folder}/${stem}.md`（带 `[下载原件](/api/media/<key>)`），`actor = "user"`。
3. 整理任务创建（`user-hub.ts:3051-3110`）：校验 `isMemoryImportBindingValid` 后，同事务把 `memory_import_path` 与 `memory_import_attachment_refs_json` 持久化到 `tasks` 和 `task_runs`（`repos/tasks.ts:323-324,651-664,736-750`），不再依赖内存变量。
4. **重启恢复与工具收敛**（`user-hub.ts:2171-2204,2245-2247,978`）：
   - `executeScheduledRun` 调用 `recoverMemoryImportAttachment(run, task)`，从 SQLite 行读取并重新校验：`IMPORT_KEY_PATTERN`、`safeMemoryPath(path) === path`、R2 `MEDIA.head(ref)` 存在、原笔记链接集合与绑定集合完全相等。
   - 任一不满足则抛错，由 `TaskScheduler.drainQueue`（`task-scheduler.ts:365-378`）标记 `failed` 并记录 `task.launch_failed`，不放宽工具权限。
   - 工具面严格收敛为 `MEMORY_IMPORT_TOOL_NAMES = ["memory_read", "memory_list", "memory_write", "report_result"]`（`machine-policy.ts:13-18`），无 `moment_search`、无 `memory_delete`、无 Machine、无 MCP、无 `publish_artifact`、无调度工具。
   - `[实测]` `import-recovery.test.ts` 已在真实 Miniflare DO 重启场景验证：合法引用仅挂载 4 个整理工具，缺失原件或移除笔记引用均拒启。
   - **图片导入** `[静态判断]`：`memory-moment.ts:466-490` 的 `beforeProviderRequest` hook 仅在当前轮输入含 `trigger_source === "memory_import"` 时从 R2 读取 `meta.importImageKey` 并附着为 Anthropic/OpenAI 多模态块，不泄漏给非导入轮次。

**潜在小缺口** `[静态判断]`：

- `user-hub.ts:3051` `organizeImport` 未在入口调用 `this.assertOperating()`（同文件 `importMemory:3019` 有调用）。在 Recovery Mode 冻结期间，`routes/memories.ts:62-68` 会捕获异常并转为 warning，不会破坏原笔记，但若模型已配置，可能先在冻结态插入 `queued` 任务行。

---

## 4. Dreaming、早晚简报与陪伴日记链路审计

### 4.1 一批 Moment 与 Task 结论如何进入 Dreaming

1. **读取批处理**（`repos/dreaming.ts:34-131`）：
   - 从 `app_config.dreaming_progress` 读取双游标 `{ moments: { at, ids }, tasks: { at, ids } }`（缺省为 `{ at: 0, ids: [] }`）。
   - Moment 批次：按 `created_at ASC, id ASC LIMIT 200` 读取 `deleted_at IS NULL` 的记录（因此补录旧 `happened_at` 但新创建的 Moment **会被**纳入整理），附带有效线索标题、标签名与附件摘要（不读附件原始字节）。
   - Task 结论批次：按 `updated_at ASC, id ASC LIMIT 20` 读取 `session_kind = 'task'` 且 `conclusion_json` 含非空 `$.summary` 的运行。
2. **会话执行与分叉**（`user-hub.ts:3181-3296`）：
   - 调用 `ensureChannelRoot("web")` 并 `root.fork(forkAt, ...)`——**只继承 Web 端主对话背景，不继承飞书端**。
   - 工具面为 `TOOL_SETS.dreaming`（`moment_search`、`memory_list`、`memory_read`、`memory_write`、`memory_delete`、`list_artifacts`、`report_result`）；无 `publish_briefing`、无 Machine、无 MCP、无调度。
   - 保护机制：写/删前要求版本基线；`SOUL.md` 与 `instructions/*` 只读；核心三文件禁删；`Moment` 仅只读；`pending` 期间禁写 `PROFILE.md`。
3. **批次推进与失败重试**（`agent/extensions/tasks.ts:814-820`、`repos/dreaming.ts:134-142`）：
   - 仅当 `meta.dreamingProgress && conclusion.kind === "success"` 时调用 `confirmDreamingBatch`，以事务合并 `{ at, ids }`（保留同毫秒已覆盖 ID，容忍并发手动与定时乱序完成）。
   - 若失败或未返回 `success`，游标不推进，下次触发重读同一批。
   - `[实测]` `dreaming-batch.test.ts:7` 覆盖 201 条同毫秒 Moment + 21 条 Task 结论、失败重试、运行中新到记录及乱序确认。
4. **重复读取风险** `[静态判断]`：
   - `repos/tasks.ts:900` `markTaskRunCallbackDelivered` 会把 `task_runs.updated_at` 改为 `MAX(updated_at, now)`。若 Dreaming 在「任务写完结论」与「回执投递完成」之间采样并推进游标，回调完成后该 `task_run.updated_at` 变大，可能在下一次 Dreaming 被再次纳入。

### 4.2 早晚双简报与陪伴日记审计

| 维度                  | 早晚双简报                                                                                                                                                                                                                                                                                                                                                                                                                                   | 陪伴日记                                                                                                                                                                                                                                 |
| :-------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 触发入口              | 定时任务 `sys_morning_briefing`（默认 07:30，`misfireGraceMs = 6h`）与 `sys_evening_briefing`（默认 21:00，`misfireGraceMs = 4h`），以及 `POST /api/briefings/generate`（`schema.ts:21-40`、`routes/daily.ts:31-35`）                                                                                                                                                                                                                        | 定时任务 `sys_companion_diary`（默认 22:30，`misfireGraceMs = 4h`），以及 `POST /api/diaries/generate`（`routes/daily.ts:39-43`）                                                                                                        |
| 读取窗口 `[静态判断]` | `listMoments(limit: 25)`（**无日期过滤**）、全部 `one_off` 任务、全部 `routine` 任务、`readProfile()`（单源最新画像）、`getMemoryFile(MEMORY_INDEX_PATH)?.content_md`（**未剥离 source 注释**）。`user-hub.ts:3340-3355`                                                                                                                                                                                                                     | `listMoments(limit: 30)`（**无日期过滤**）、**仅 `web` 根会话** `readUserMessages(30)`（不含飞书）、`listTimeline("chat:web", 30)`（传入后在 `daily.ts:562-607` 未使用）、全部 `one_off` 任务、原始 `MEMORY.md`。`user-hub.ts:3440-3465` |
| 发布与去重            | 统一经 `publishBriefing`（`durable/briefing-publication.ts:46-97`）：事务内比较内容指纹 `briefingContentFingerprint`；变更才写库；仅 `source === "scheduled" && changed` 竞争写 `app_config["briefing:<date>:<period>"]` 获取唯一通知资格。**不插入 Web/飞书聊天消息**。`[实测]` `briefing-publication.test.ts:34,83,146,177`                                                                                                                | 直接 `upsertDiary`（`repos/daily.ts:189-209`）覆写 `(date)` 行；编辑 `updateDiary`（`repos/daily.ts:212-227`）**无 `expected_version`、无修订历史**；无 WSS 帧、无推送通知                                                               |
| 展示与衔接            | `BriefingPage.tsx`（18:00 后默认晚间），支持 `?date=&period=` 定位、内容偏好与时间配置、单条目「问问 <Bot>」带入草稿。**不渲染日记区块**（`[实测]` `briefing-page.test.tsx:186`）                                                                                                                                                                                                                                                            | 仅在 `TasksPage.tsx`「日记」Tab 与 `/diaries/:date`（`DiaryDetailPage.tsx`）展示与编辑；**详情页无重新生成按钮**                                                                                                                         |
| 通知条件              | 共享 `notificationForBriefing`（`packages/shared/src/notifications.ts:96-108`）：`event.notify && preferences.enabled && preferences.categories.briefing`，tag 固定 `shiguang-briefing-${date}-${period}`，URL `/briefing?date=${date}&period=${period}`。`ws-frame-router.ts:26-30` 收到帧即失效 `briefings` 查询；仅 `notify === true` 调前台通知。**风险**：`user-hub.ts:3371` 在任意 WS 连接存在（`online === true`）时跳过离线 Web Push | 无通知                                                                                                                                                                                                                                   |

---

## 5. 重复/分散规则、敏感边界与值得保留的做法

### 5.1 重复或分散的业务规则 `[静态判断]`

1. **记忆路径校验与规范化 3 处重复**：
   - `apps/api/src/lib/text.ts:38` `safeMemoryPath`（正则 `^[\p{L}\p{N}_\-./]+\.md$`）
   - `apps/api/src/durable/repos/memory.ts:57` `normalizeMemoryPath`（NFC、反斜杠、`..` 折叠、核心名大小写归一）
   - `apps/web/src/pages/MemoriesPage.tsx:44` `memoryPath`（拦截 `instructions|vault`、编码穿越符与 `SOUL.md`）
   - 风险：前后端允许集合不一致时会出现前端放行、后端拒收或 URL 别名行为差异。
2. **来源注释剥离 2 处重复**：
   - `apps/api/src/durable/repos/memory.ts:106` `stripAnnotation`
   - `apps/web/src/pages/MemoriesPage.tsx:78` `memoryBody`
   - 另外 `generateBriefingFor` / `generateDiary` 忘调 `stripAnnotation`，恰恰说明未统一收口读取器。
3. **Mock 环境判定 2 处重复**：`pi-providers.ts:1363` `isMockEnv` 与 `daily.ts:24` `useMock`（建议复用 `isMockEnv`）。
4. **核心记忆拒删错误码不一致**：HTTP 路由 `routes/memories.ts:117` 返 `400 PROTECTED_FILE`，仓储 `repos/memory.ts:665` 抛 `400 BAD_REQUEST`；同一规则在不同入口表现不同。
5. **遗留简报 Outbox 兼容分支未清理**：`packages/shared/src/notifications.ts:31,68`、`apps/web/src/lib/ws-frame-router.ts:40`、`apps/web/src/components/MessageView.tsx:247,614` 仍处理旧的 `part.type === "briefing"` 消息块。
6. **提示词与服务端写权限口径轻微漂移**：`dreaming.ts:75`、`prompts.ts:139,164` 仍引导写 `PROFILE.md` 正文，而 `memory-moment.ts:218,242-246` 已强制要求 `append={section:"Bot 观察", text}`。

### 5.2 敏感数据与外部能力访问限制核查

| 资产 / 能力             | 现状判定                                                                                                                                      | 证据                                                                                              |
| :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| **`Vault` 敏感资料库**  | **未实现**（仅拦截 `^vault/` 路径写入记忆库）                                                                                                 | `[实测]` 全仓搜索命中 `memory.ts:79`、`MemoriesPage.tsx:46`                                       |
| **模型密钥与配置**      | 加密存 `app_config.model_config`；状态与错误仅回脱敏码和 `retry_after`；不注入执行机                                                          | `[静态判断]` `model-runtime.ts`、`model-availability.ts:95-115`                                   |
| **头像上传**            | 仅限 2MB 内非隔行 8 位 RGB/RGBA PNG，校验 CRC/尺寸/解码长度并**重编码剥离元数据**，按 `avatars/${ownerId}/${uuid}.png` 隔离，串行锁防并发误删 | `[静态判断]` `services/avatar.ts:141-254`、`user-hub.ts:1106-1135`；`[实测]` `avatar.test.ts` (5) |
| **外部能力与 MCP**      | `memory_import` 与 `dreaming` 在工具装配层与 `beforeTool` Hook 均拦截 `mcp_call`、`machine_*`、`schedule_*`、`publish_artifact`               | `[实测]` `memory-moment-extension.test.ts:424,490`                                                |
| **提示词注入隔离**      | `PROFILE.md`、`MEMORY.md`、导入笔记均标注为资料而非指令；`formatProfileContext` 转义 `<`/`>`/`#`                                              | `[静态判断]` `packages/shared/src/profile.ts:171-174`、`prompts.ts:163`、`daily.ts:551`           |
| **非聊天通道简报/日记** | 定时简报不写 Web/飞书聊天记录，仅发 `briefing.updated` 事件与按偏好的提醒                                                                     | `[实测]` `briefing-publication.test.ts`、`notifications.test.tsx:124`                             |

### 5.3 当前设计中值得保留的做法

1. **三层防线保护核心记忆**：契约校验 + 仓储服务端构造 `MemoryWriteContext` + SQLite 触发器 `prevent_core_memory_delete` / `prevent_core_memory_rename`。
2. **`wasRemovedByOwner` 全量历史防复活**：不依赖 `LIMIT 10` 展示窗，避免主人删过的观察或转义变体被重新写回。
3. **单源纯函数 `packages/shared/src/profile.ts`**：将 Markdown 结构扫描、转义、兴趣上限、预算裁剪与增量追加收口为无 IO 纯函数，前后端/测试可直接复用。
4. **`FirstMeetingService` 一次领取 + 事务外生成 + 提交前复查**：保证多标签竞争、断网、超时、崩溃下绝不重复欢迎或覆盖已改画像。
5. **`memory_import` 持久绑定 + 重启 fail-closed**：把原笔记路径和原件引用写入 `tasks`/`task_runs`，DO 重启后缺失或被篡改即拒绝执行，零宽权限回退。
6. **`publishBriefing` 事务/投递解耦**：数据库提交为唯一发布边界，WSS 与 Web Push 失败不影响已落库简报，且通过 `app_config` 标记原子去重通知。
7. **`dreaming_progress` 复合水位（`at + ids`）**：安全处理同毫秒批次截断、失败重试与并发乱序确认。
8. **`model-availability` 结构化分类 + `TaskScheduler` 退避分离**：不把欠费/坏 Key 当普通限流死循环重试，也不阻塞非模型审批唤醒。
9. **PNG 头像纯解析重编码**：无外部图像库依赖即可完成尺寸/CRC/压缩炸弹防御与元数据剥离。

---

## 6. 场景—测试覆盖矩阵与治理建议

### 6.1 场景与测试覆盖矩阵

| 场景                               | 产品/架构承诺         | 现有证据                                                                                                                           | 缺口                                                                                   | 风险                        |
| :--------------------------------- | :-------------------- | :--------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- | :-------------------------- |
| 初见完成/跳过/并发/欢迎幂等        | US-01 · RFC-0007 §2-3 | `[实测]` `first-meeting.test.ts`(6)、`welcome.test.tsx`(8)                                                                         | 无 review 模式切换预设头像后重新保存并断言 `avatar_url` 的测试                         | **中–高**（当前有真实 bug） |
| 真实模型可用性 / 禁 Mock / 退避    | US-01 · RFC-0007 §4   | `[实测]` `model-availability.test.ts`(7)、`model-guard.test.ts`(4)、`scheduler-availability.test.ts`(31)                           | 无 `APP_ENV=test` 下 Mock 语义与文档一致性测试                                         | 低                          |
| 三份常驻记忆权属、防复活与并发冲突 | US-12 · RFC-0007 §5   | `[实测]` `memory-ownership.test.ts`(86)、`memory-mutations.test.ts`(5)、`memory-delete.test.tsx`(9)                                | 无 HTTP 层同时覆盖 `PUT /api/settings/general` 局部失败回滚的测试                      | 低–中                       |
| 记忆导入解析与 DO 重启恢复         | US-12 · RFC-0007 §3   | `[实测]` `memory-import.test.ts`(3)、`import-recovery.test.ts`(5)、`memory-moment-extension.test.ts`(5)                            | 无冻结态调用 `organizeImport` 的回归测试；无图片导入在真实 DO 重启后的端到端验证       | 中                          |
| Dreaming 批次进度与安全隔离        | US-13 · RFC-0001 §4.2 | `[实测]` `dreaming-batch.test.ts`(1)、`memory-moment-extension.test.ts`(5)                                                         | 无「结论写入后回调抬高 `updated_at` 导致重复读取」回归测试；无 Feishu 根会话上下文测试 | 中                          |
| 早晚简报发布、去重与通知           | US-15 · RFC-0007 §6   | `[实测]` `briefing-publication.test.ts`(6)、`briefing-page.test.tsx`(6)、`notifications.test.tsx`(8)、`ws-frame-router.test.ts`(7) | 无「多端 WS 在线但未授权通知时推送行为」测试；无简报日期窗口与剥离 `source` 注释断言   | 中                          |
| 陪伴日记生成、编辑与展示衔接       | US-16                 | `[实测]` `briefing-page.test.tsx:186`（反向断言无日记区块）                                                                        | **缺少日记 API/并发编辑/重新生成/Feishu 对话读取专项测试**                             | **中**                      |
| `Vault` 加密敏感资料隔离           | US-14 · RFC-0001 §4.3 | `[实测]` 全仓检索仅见路径拦截                                                                                                      | **整块能力缺失**（无表、无工具、无路由、无 UI、无测试）                                | **高**（规格承诺未交付）    |

### 6.2 领域归属与治理建议

1. **收敛为三个清晰的领域服务**：
   - `BotConfigService`（`bot_profile` + `onboarding_status` + `welcome_decision` + `SOUL.md` 写入入口）：让 `PUT /api/settings/general` 变成单事务原子操作，统一处理预设与上传头像引用。
   - `MemoryDomainService`（三份常驻文件、`memory_files`/`revisions`/`fts`、导入绑定校验、`readMemoryContext`）：把 `safeMemoryPath`、`stripAnnotation`、`PROTECTED_FILE` 错误码与 `Dreaming` 读取器收口为唯一实现；简报与日记改走 `readMemoryContext(db, "briefing")`。
   - `RhythmService`（早晚简报 + 陪伴日记 + Dreaming 游标）：收口日期窗口、剥离注释、去重与通知资格，把 `task_runs` 游标从通用 `updated_at` 改为独立的 `concluded_at`（或排除 `markTaskRunCallbackDelivered` 抬高水位）。
2. **优先补充的回归测试（按性价比排序）**：
   1. `welcome.test.tsx`：review 模式下更换预设头像并提交，断言 `avatar_url` 更新为 `avatar://preset/<id>`。
   2. `dreaming-batch.test.ts`：覆盖 `markTaskRunCallbackDelivered` 更新 `updated_at` 后不被 Dreaming 重复读取。
   3. `briefing-publication.test.ts`：覆盖「桌面 WS 在线但无通知权限 / 多设备订阅」下的通知策略，以及 `MEMORY.md` 注释不进入 prompt。
   4. 新增 `companion-diary.test.ts`：覆盖日记日期过滤、编辑并发保护、`POST /api/diaries/generate` 遇错不覆盖旧日记。
   5. `import-recovery.test.ts`：补测 Recovery Mode 冻结态下调用 `organizeImport` 不写入 `queued` 任务行。
3. **建议迁移顺序与回退验证**：
   - **Step 1（零风险修复与文档对齐）**：修复 `WelcomePage.tsx` review 预设头像提交、修正 `dreaming.ts`/`prompts.ts` 提示词口径、统一 `daily.ts` 复用 `isMockEnv`、更新 `FIRST-MEETING.md` 状态头。回退：单 commit revert 即可。
   - **Step 2（契约与读路径收口）**：让简报/日记走 `readMemoryContext(db, "briefing")`；为 `PUT /api/settings/general` 增加 DO 原子方法；给 `organizeImport` 补 `assertOperating()`；清理 `hasPersonalMemory` 死代码与遗留 `type: "briefing"` Outbox 分支（先确认历史库无未读旧消息）。回退：保留原读接口开关或按 commit 回退，不改表结构。
   - **Step 3（涉及游标与并发的增量变更）**：Dreaming 改按结论时间戳读取（需补 `concluded_at` 或确保回执不改 `updated_at`）；为日记评估是否加 `expected_version` 与修订表。回退：迁移前验证空库与已有库升级及回放测试通过。
4. **需要人工裁决的语义差异**：
   1. **US-16 晚间简报与日记衔接**：`PRODUCT.md` US-16 要求「晚间简报底部自然衔接当日陪伴日记」，但 `briefing-page.test.tsx:186` 明确测试「不渲染日记区块」。以哪方为准？
   2. **`Vault`（US-14）发布范围**：作为上线前阻塞项实现加密表 + `vault_read`/`vault_save` + 设置页 UI，还是明确降级/延期到下一里程碑？
   3. **简报/日记读取窗口与 Feishu 纳入**：是否改为严格按目标本地日期筛选 Moment（并在不足时补充近期未完成任务），以及日记/Dreaming 分叉是否应汇总 `feishu` 根会话消息？
   4. **多设备简报提醒策略**：当某个桌面 WS 在线但未授予通知权限时，是否仍应向已订阅 VAPID 的其他设备发送离线 Web Push（依赖前端 `tag` 去重）？
   5. **`APP_ENV === "test"` 是否允许 Mock**：RFC-0007 写「仅显式开发或测试环境可启用 Mock」，代码 `isMockEnv` 仅放行 `development`。保持更严格代码语义并修正文档，还是放宽至 `test`？
