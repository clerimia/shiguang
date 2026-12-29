# Phase 1–8 后续工单草案（DRAFT · 未发布）

> [!CAUTION]
> **本文件仅为工单草案**。依据 `#56` 验收约束，本阶段**未在 GitHub 创建或发布任何新工单**，也未启动任何实施。待维护者审阅并完成对应人工裁决项（`HD-01`–`HD-09`）后，再按阶段建票推进。

> **关联父规格**：`clerimia/shiguang#51`  
> **基线提交**：`77a9490`  
> **引用报告**：[00-synthesis-and-roadmap.md](file:///e:/job/shiguang/docs/governance/phase-0/00-synthesis-and-roadmap.md)、[decisions-q1-q36.md](file:///e:/job/shiguang/docs/governance/phase-0/decisions-q1-q36.md)

---

## 1. 与既有工单去重与上线门禁对照表 `[实测]`

基于 `gh issue view` 实核状态（`2026-12-29`）：

| 既有工单  | 状态     | 标题                                      | 与本治理草案的边界与去重策略                                                                                                                                                                              |
| --------- | -------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`#19`** | `OPEN`   | Spec: 拾光首次生产上线与持续升级          | **并行协调，不合并**：本治理 Epic (`#51`) 聚焦代码可读性与架构边界，不修改 `#19` 的首发上线放行条件。                                                                                                     |
| **`#20`** | `CLOSED` | `[P0] 建立工程质量基线与分阶段 CI`        | **已交付基线**：Phase 2 沿用其 10 作业并行 CI、`ci-gate` 汇总守卫及 `scripts/*.test.mjs` 模式，不重复建 CI 框架。                                                                                         |
| **`#21`** | `OPEN`   | `[P1] 清理历史兼容包袱与过期测试`         | **复用不重复立项**：本草案 Phase 7 **不另开**泛化的历史清理工单，而是将 Phase 0 新发现的 `hasPersonalMemory` 死代码、旧 `type: "briefing"` Outbox 兼容、版本常量漂移及测试归属整理追加/对齐至 **`#21`**。 |
| **`#22`** | `CLOSED` | `[P0] 建立 Playwright 核心用户流程`       | **已交付套件**：Phase 2 仅将现有 `e2e/` 接入 `typecheck` 与 CI，Phase 8 复跑现有套件，不重写 Playwright 框架。                                                                                            |
| **`#24`** | `OPEN`   | `[P1] 前端分包与 Worker 构建体积治理`     | **独立不重叠**：构建体积与分包优化留给 `#24`；本治理只控代码结构与模块边界（如不破坏 `model-catalog.ts` 轻量按需引入）。                                                                                  |
| **`#25`** | `OPEN`   | `[P1] 依赖更新自动化与供应链保护`         | **独立不重叠**：依赖升级、锁文件策略与供应链工具留给 `#25`；本治理禁止顺带升级无关依赖或引入新 DI/状态库。                                                                                                |
| **`#33`** | `CLOSED` | `[P0] Memory 与 Moment Extension 模块化`  | **已交付基线**：Phase 3/5 在其模块化基础上继续收口 `UserHub` 域服务与重复纯规则，不推翻重来。                                                                                                             |
| **`#42`** | `OPEN`   | `[P1] 虚拟桌面完整接入与隔离验收`         | **独立不重叠**：保留给 `#42`，不阻塞 `#51` 架构治理。                                                                                                                                                     |
| **`#43`** | `OPEN`   | `[P1] 云端 SSH 代安装可行性与受控接入`    | **独立不重叠**：保留给 `#43`（注意 `04` 审计记录 `ssh2` 在 `workerd` Wasm 失败事实）。                                                                                                                    |
| **`#45`** | `OPEN`   | `[P0] Go Machine 真实 VPS 安装与升级验收` | **上线硬门禁保留**：`#51` Phase 7 的代码校验与协议测试**绝不替代** `#45` 真机 VPS systemd 安装与升级回滚验收。                                                                                            |
| **`#46`** | `OPEN`   | `[P0] 浏览器公网人工接管端到端验收`       | **上线硬门禁保留**：`#51` Phase 6 模拟器测试**绝不替代** `#46` 公网真浏览器接管验收。                                                                                                                     |
| **`#50`** | `OPEN`   | `[P0] 首次生产上线验收`                   | **上线硬门禁保留**：`#51` Phase 8 完成报告不代替 `#50`；`Vault`（`HD-03`）是否阻塞 `#50` 由主人另行裁决。                                                                                                 |

---

## 2. Phase 1–8 后续工单草案明细

### Phase 1 · 规范与文档对齐（可与 Phase 2 并行）

#### `DRAFT-P1-01`：[工程治理 · Phase 1] 建立精简索引与工程/协作规范体系并对齐文档漂移

- **证据**：`01` G-12/G-14；`02` 执行摘要（`ARTIFACTS.md` 状态滞后）；`03` §0/§1.3（`FIRST-MEETING.md` 滞后、`APP_ENV=test` 口径）；`04` §4.3（`TOOLS.md` vs `agent/profile.ts`）；`migrations.ts:57-61` vs `AGENTS.md` §5。
- **目标**：按 Q1–Q15、Q28–Q29 建立唯一适用的工程规范（通用、前端、后端、测试、例外审批流程与正反例），保持 `AGENTS.md` 简短索引，修正 5 处文档与代码状态漂移。
- **范围**：`AGENTS.md`、`docs/governance/**`、`docs/arch/{ARTIFACTS,FIRST-MEETING,TOOLS}.md`。
- **禁止变化**：不修改任何 `.ts`/`.tsx`/`.go` 业务代码、测试、配置或数据库 schema；不擅自变更 `HD-06/07/08` 涉及的产品或 schema 规则。
- **验收入口**：人工审阅导航路径与正反例；`pnpm format:check`（仅检查本次改动文档）。
- **前置依赖**：Phase 0 `#56` 完成；涉及 `APP_ENV=test`、`migrations.ts` 规则、`TOOLS.md` 需先拍板 **`HD-06` / `HD-07` / `HD-08`**。
- **回退办法**：纯文档 PR，单次 `git revert` 即可无副作用回退。

---

### Phase 2 · 自动检查、增量基线与统一入口（可与 Phase 1 并行）

#### `DRAFT-P2-01`：[工程治理 · Phase 2a] 修复 `.prettierignore` 并清零 54 个既有格式差异

- **证据**：`01` G-01（`pnpm format:check` exit 1，54 个文件差异，含 `.agents/skills/ui-sdk/**` 4 个文件 `[实测]`）。
- **目标**：排除第三方技能参考目录 `.agents/`，对仓内自有 50 个差异文件执行 Prettier 格式化，使 CI `format` 作业恢复绿灯。
- **范围**：`.prettierignore` 与 Prettier 报告的 50 个仓内自有文件。
- **禁止变化**：禁止夹带任何语义修改、重命名、逻辑调整或忽略自有业务源码；建议单独格式化 PR 以便审查。
- **验收入口**：`pnpm format:check`（exit 0）、`pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`（对比无功能改动）。
- **前置依赖**：无（可立即启动，与 `DRAFT-P1-01` 并行）。
- **回退办法**：独立纯格式提交，单 commit `git revert`。

#### `DRAFT-P2-02`：[工程治理 · Phase 2b] 落地架构边界、规模阈值棘轮基线与统一检查入口并接入 CI

- **证据**：`01` §2.2–2.4、§3、§5.3（`STR-03`/`STR-04`/`STR-07`/`STR-13`/`TST-01`）；`01` 实测 2 组运行时环、多处越层、20 文件 >600L、`e2e/` 未入 `tsc` 与 `ci.yml`。
- **目标**：
  1. 实现可复现的架构检查（依赖环 SCC、跨包私有路径、`shared` 反向依赖、分层禁导入）与文件行数守卫（`≤600` 正常、`601–800` 提醒、`>800` 阻断新增、`>1000` 重点治理；单列排除 `generated/` 与测试）；
  2. 记录存量违规基线文件（禁止总数相抵，清除后不自动回填，迁移模块不得退化），并附例外登记字段（理由/审批/回收阶段）；
  3. 提供统一检查入口脚本（区分通过/失败/未执行项）并接入 `e2e/` 类型检查与 `.github/workflows/ci.yml`（沿用 `#20` `ci-gate` 汇总守卫，不重写 CI）；
  4. 为所有检查脚本编写合成样例自测（600/601/800/801/1000/1001 行、越层、循环、等量替换违规、缺失作业）。
- **范围**：`scripts/`、`eslint.config.mjs`、根目录/CI `tsconfig`（仅覆盖 `e2e/`）、`.github/workflows/ci.yml`、`package.json`、基线清单文件。
- **禁止变化**：不修改业务实现；不把未经 **`HD-09`** 校准的 AST 函数/组件/参数/嵌套预算设为硬门槛；不削弱 `#20` 已有 CI 门禁或替换 ESLint/Prettier；不借此修改构建分包（留给 `#24`）或依赖（留给 `#25`）。
- **验收入口**：`node --test scripts/*.test.mjs`、统一检查脚本（全量与快速模式）、`scripts/ci-gate.test.mjs`、合成正反样例输出报告。
- **前置依赖**：`DRAFT-P2-01`（保证格式全绿）；涉及 AST 校准阈值与例外规则须先过 **`HD-09`**。
- **回退办法**：移除新增检查作业接线或 `git revert`，不影响运行时产物与数据。

---

### Phase 3 · Moment Stream 纵向试点（依赖 Phase 1 + Phase 2 + `HD-01`）

#### `DRAFT-P3-01`：[工程治理 · Phase 3 · Slice 1] 收口 Chat 引用草稿（Handoff）公开能力并统一满额与重试行为

- **证据**：`01` G-04/G-08/G-13；`02` §3.2、§4（`DIFF-HANDOFF-20`）；`handoff.ts:11,98-104`、`MomentStreamPage.tsx:353-359`、`ArtifactDetailPage.tsx:92-101`、`ChatPage.tsx:214,222-227`。
- **目标**：在 `handoff.ts`（或 `features/chat/handoff`）收口 `addPendingHandoff` 纯决策函数（返回 `{ next, added, skipped, reason }`），按 **`HD-01`** 决议统一 Moment/Thread/Artifact 三入口满载、批量超额、重复点击与 10 条线索上限处理；修复 `ChatPage` 失败重试复用原 `client_event_id`（`DEF-04`）与统一空文本兜底文案（`DEF-05`）。
- **范围**：`apps/web/src/lib/handoff.ts`、`MomentStreamPage.tsx`、`MomentDetailSheet.tsx`、`ArtifactDetailPage.tsx`、`ChatPage.tsx`、相关共享常量及对应单测。
- **禁止变化**：未取得 `HD-01` 拍板禁止改变既有满额产品交互；不修改 `sessionStorage` 键名与存储结构；不改变「带入不自动发送、可移除、原记录不变」承诺。
- **验收入口**：`handoff.test.ts`、`moment-stream.test.tsx`、`artifacts.test.tsx`、`artifact-versions.test.tsx`、`chat-references.test.tsx`（含新增 `TST-02` 三入口满载 UI 测试与 `TST-03` 重发同 ID 测试）；`1440×900` / `960×768` / `375×812` 三档走查。
- **前置依赖**：**`HD-01`** 拍板；`DRAFT-P1-01`、`DRAFT-P2-02`。
- **回退办法**：纯前端模块与页面调整，无服务端/DB 变更，单 PR `git revert`。

#### `DRAFT-P3-02`：[工程治理 · Phase 3 · Slice 2] 从 `UserHub` 抽出 `MomentService`（保留原 RPC 契约）

- **证据**：`01` G-03/G-10；`02` §1–2、§7.2；`user-hub.ts:1216-1435`（Moment/Thread/Tag 读写与生命周期）、`MomentStreamPage.tsx`（946L）。
- **目标**：建立注入最小依赖的 `MomentService` 类，收口 `createMoment/updateMoment/deleteMoment/restoreMoment/applyMomentLinkPreview` 的锁、单事务编排与提交后广播；`UserHub` 仅保留 RPC 入口与 `assertOperating()` 委托。同步按内聚职责拆分 `MomentStreamPage.tsx`（使其退出 `>800` 行拦截档，禁止机械搬运 JSX）。
- **范围**：`apps/api/src/durable/moment-service.ts`、`user-hub.ts` 委托层、`apps/web/src/pages/MomentStreamPage.tsx` 子视图与试点阅读路径对比记录。
- **禁止变化**：不改变 SQLite schema、R2 key 格式、`POST /api/moments` 墓碑 `410` vs Webhook `200` 契约、SSRF 规则、离线队列键名、零 AI 触发红线。
- **验收入口**：`api/test/moments.test.ts`、`moment-lifecycle.test.ts`、`thread-summary.test.ts`、`web/src/test/moment-stream.test.tsx`、`pwa-offline.test.tsx`、Playwright `e2e/core-flows.spec.ts` 与 `e2e/pwa-offline.spec.ts`；统一检查入口 + 三档视口走查。
- **前置依赖**：`DRAFT-P3-01` 完成并验证。
- **回退办法**：`UserHub` 保留同签名入口且零存储变更，单 PR `git revert`。

#### `DRAFT-P3-03`：[工程治理 · Phase 3 · Slice 3] 抽出 Chat 引用解析模块并修复标题泄露与 Artifact 重试幂等

- **证据**：`02` §3.2、§5.1（`DEF-02` `user-hub.ts:489`、`DEF-03` `user-hub.ts:1763-1767`、`DEF-05` `user-hub.ts:1772-1777`）。
- **目标**：先补回归测试复现 `DEF-02`（v1→v2 改名引用 v1）与 `DEF-03`（交付删除后重试同 `client_event_id`），再抽出 `resolveChatReferences` 纯编排模块：修复 `rev.title`、对 `artifactDetails` 失效分支补 `submissionByRequest` 幂等返回 `202`、复用统一兜底文案。
- **范围**：`apps/api/src/durable/chat-handoff.ts`、`user-hub.ts`（`sendChat` 调用点）、`apps/api/test/` 回归测试。
- **禁止变化**：不改变失效引用**新发送** 400 行为；不放宽精确引用范围（不扩邻近记录）；不改变 `pi-durable` 提交日志格式。
- **验收入口**：`moments.test.ts`、`artifact-publication.test.ts`、新增 `DEF-02`/`DEF-03` 回归测试、统一检查入口。
- **前置依赖**：`DRAFT-P3-02` 完成；可在 Phase 3 结尾输出“Moment Stream 重构前后阅读路径对比”作为后续样板。
- **回退办法**：保持 `UserHub.sendChat` 既有签名与零 schema 变更，单 PR `git revert`。

---

### Phase 4 · 共享能力推广（Expand 阶段，依赖 Phase 3）

#### `DRAFT-P4-01`：[工程治理 · Phase 4] 推广 `packages/shared` 领域子路径、解环 `api/lib` 与统一跨层纯工具

- **证据**：`01` §2.2（`contracts.ts` 2,237L）、§3.1（`api/src/lib/{errors,logger,text}.ts` 运行时环）、§3.2（`repos/moments.ts→services/link-preview.ts`、`web/lib→pages`、`web/components→pages`）、G-14（版本常量 `0.1.0` vs `0.0.0`）；`03` §5.1（路径规范化 3 处、注释剥离 2 处重复）。
- **目标**：按 **Expand** 原则将 `packages/shared/src/contracts.ts` 按域拆分并通过 `package.json` `exports` 暴露子路径（保留根出口兼容）；解开 `api/src/lib` 3 文件运行时环；下沉 `extractDomain`、路径规范化、注释剥离、版本常量与 `machineCommands` 纯函数；将 `BrowserHandoffView` 依赖下移消除 `web/components→pages`。
- **范围**：`packages/shared/src/`、`packages/shared/package.json`、`apps/api/src/lib/`、`apps/web/src/lib/`、`apps/web/src/components/`（消费者仅切换必要引用，暂不删除根出口）。
- **禁止变化**：不破坏现有 `@shiguang/shared` 根出口兼容性；不改变任何 Zod 校验规则或错误码语义；不拆分新 workspace。
- **验收入口**：`shared`、`api`、`web`、`machine` 全量单测 + `typecheck` + Phase 2 依赖图检查（确认 `api/lib` SCC=0、`web/lib→pages` 与 `web/components→pages` 归零）+ `pnpm build`。
- **前置依赖**：Phase 3 完成（验证过共享模式）。
- **回退办法**：保留根出口与旧文件兼容转发，单 PR `git revert`。

---

### Phase 5 · 业务领域迁移（5A ∥ 5B，随后 5C；依赖 Phase 4）

#### `DRAFT-P5-01`：[工程治理 · Phase 5A] 收口 Artifacts 发布/分享读投影（零安全边界变更）

- **证据**：`02` §5、§7.2 Slice 4；`01` §3.2（`repos/artifacts.ts→artifact-shares.ts`）。
- **目标**：在冻结 `artifact_shares` 表与 `routes/share.ts` 安全头的前提下，抽出 `ArtifactService` 统一私有/公开/Handoff 的修订投影与级联撤回协调，让 `repos/artifacts.ts` 退回纯仓储。
- **范围**：`apps/api/src/durable/artifact-service.ts`、`repos/artifacts.ts`、`user-hub.ts` 委托层、`apps/api/test/`。
- **禁止变化**：不修改 `Cookie+CSRF` 鉴权、`PUBLIC_SHARE_ENABLED` 默认关闭、`share_epoch` 单调递增、`binding_id` 换版失效、撤销不恢复、`/share/*` `no-store` 与双层沙箱 CSP；不触碰 `/api/media/:key` 对 `artifacts/*` 的阻断。
- **验收入口**：`artifact-publication.test.ts`、`artifact-sharing.test.ts`、`artifact-share-lifecycle.test.ts`、`web/src/test/artifacts.test.tsx`、`artifact-versions.test.tsx`、依赖检查。
- **前置依赖**：Phase 4 完成（可与 `DRAFT-P5-02` 并行）。
- **回退办法**：零 schema/路由变更，单 PR `git revert`。

#### `DRAFT-P5-02`：[工程治理 · Phase 5B] 抽出 `BotConfigService` 与 `MemoryService` 并修复头像、原子设置与错误码

- **证据**：`03` §0.1 (`DEF-01`)、§0.8 (`STR-14`)、§5.1 (`DEF-11`、`STR-05`)；`01` §3.2（`repos/memory.ts→services/profile.ts`、`routes/memories.ts→repos/memory.ts`）。
- **目标**：① 抽出 `BotConfigService`，使 `PUT /api/settings/general` 单事务原子保存，修复 `WelcomePage.tsx` review 模式切换预设头像丢弃问题（`DEF-01`）；② 抽出 `MemoryService`，消除 `repos/memory.ts→services/profile.ts` 越层，统一 `PROTECTED_FILE` 错误码（`DEF-11`），为 `organizeImport` 补 `assertOperating()`（`STR-14`），提供统一 `readMemoryContext(mode)`；③ 补 `TST-05` 回归测试。
- **范围**：`apps/api/src/durable/{bot-config,memory}-service.ts`、`repos/memory.ts`、`routes/{settings,memories}.ts`、`user-hub.ts`、`apps/web/src/pages/WelcomePage.tsx`（及适度拆出 `MemoriesPage.tsx` 子面板）与测试。
- **禁止变化**：不改变 `SOUL.md`/`PROFILE.md`/`MEMORY.md` 三层防线与 SQLite 触发器；不削弱 `wasRemovedByOwner` 全量历史防复活；不放宽 `memory_import` 4 工具白名单；**不在此票实现 `Vault`**（归 `HD-03`）。
- **验收入口**：`first-meeting.test.ts`、`memory-ownership.test.ts`、`memory-mutations.test.ts`、`memory-import.test.ts`、`import-recovery.test.ts`、`avatar.test.ts`、`welcome.test.tsx`（含新用例）、`memory-delete.test.tsx`、依赖检查。
- **前置依赖**：Phase 4 完成（可与 `DRAFT-P5-01` 并行）。
- **回退办法**：保留 DO RPC 外部契约与零 schema 变更，单 PR `git revert`。

#### `DRAFT-P5-03`：[工程治理 · Phase 5C] 抽出 `RhythmService`（简报/日记/Dreaming）并对齐游标、注释与提示词

- **证据**：`03` §0.3–0.7 (`DEF-09`、`STY-05`)、§4；`04` §2.3/§4.4（`dreaming` 边界）；`01` §2.2（`daily.ts` 608L）。
- **目标**：抽出 `RhythmService`，让简报与日记改走 `MemoryService.readMemoryContext(db, "briefing")`（剥离 `source` 注释）；移除未消费的 `chatOutboxMessages`；统一复用 `isMockEnv`；对齐 `dreaming.ts`/`prompts.ts` 提示词措辞；消除 `markTaskRunCallbackDelivered` 抬高 `updated_at` 导致的重复读取风险；按 **`HD-02`/`HD-04`/`HD-05`** 决策落地晚间简报衔接、日期窗口/Feishu 纳入与多端推送策略；补 `TST-06` 与 `companion-diary.test.ts` (`TST-07`)。
- **范围**：`apps/api/src/durable/rhythm-service.ts`、`apps/api/src/agent/{daily,dreaming,prompts}.ts`、`repos/{tasks,daily,dreaming}.ts`、`user-hub.ts`、必要时 `BriefingPage.tsx` / `DiaryDetailPage.tsx` 与测试。
- **禁止变化**：不改变定时简报“不写聊天流”原则与 `app_config` 原子去重；若需新增 `concluded_at` 列须先过人工确认（`HD-07`）并验证空库与已有库升级。
- **验收入口**：`briefing-publication.test.ts`、`dreaming-batch.test.ts`、`memory-moment-extension.test.ts`、`briefing-page.test.tsx`、`notifications.test.tsx`、新 `companion-diary.test.ts`。
- **前置依赖**：`DRAFT-P5-02` 完成；**`HD-02` / `HD-04` / `HD-05`** 拍板（未拍板前可仅做剥离注释、清死参、复用 `isMockEnv` 与提示词对齐）。
- **回退办法**：不改表结构批次可单 PR `git revert`；若含游标字段变更须单独 PR 并附降级验证。

---

### Phase 6 · 核心运行时收口（严格串行分批；依赖 Phase 5）

#### `DRAFT-P6-01`：[工程治理 · Phase 6 · Batch 1] 抽出 `TaskService`、解环 `repos/{tasks,triggers}` 并统一 `syncAlarm` 与 `Late:`

- **证据**：`04` §1.2.4 (`STR-06`)、§2.3 (`DEF-10`)、§6.2 切片 1；`01` §2.2 (`repos/tasks.ts` 1,064L、`extensions/tasks.ts` 965L)、§3.1（`tasks↔triggers` 运行时环）。
- **目标**：抽出注入最小依赖的 `TaskService`（迁出任务 CRUD、`steerOrUpdateTask`、`executeScheduledRun`、`startWorkerConversation` 等）；拆解 `repos/tasks.ts` 与 `repos/triggers.ts` 运行时循环依赖；`UserHub.syncAlarm()` 复用 `TaskScheduler.nextAlarmAt()`；移除 `Late:` 双重拼接；显式阻止 `dreaming` 经 `runBinding()` 误绑 Home 及误走 `TaskCoordinator.finish()` 回流；按职责拆解 `createTaskExtension`（750L）。
- **范围**：`apps/api/src/durable/task-service.ts`、`repos/{tasks,triggers}.ts`、`task-scheduler.ts`、`task-coordinator.ts`、`agent/extensions/tasks.ts`、`user-hub.ts`（委托层）与测试。
- **禁止变化**：**禁止**同 PR 修改 `pi-durable` Hook 协议；不改变 `MAX_CONCURRENT_TASK_RUNS = 3`、Overlap 保护旧 `waiting` Run、Misfire 折叠、ModelGate 退避、Web/Feishu 根会话隔离与 `outbound_deliveries` `IN_FLIGHT` 检查点。
- **验收入口**：`task-scheduler.test.ts`、`scheduler-availability.test.ts`、`multi-channel-orchestration.test.ts`、`feishu-inbound.test.ts`、`messaging-outbound.test.ts`、`import-recovery.test.ts`、依赖环检查（`tasks↔triggers` SCC=0）。
- **前置依赖**：Phase 5 完成。
- **回退办法**：保留 DO RPC 外部契约与 SQLite 结构不变，单 PR `git revert`。

#### `DRAFT-P6-02`：[工程治理 · Phase 6 · Batch 2] 抽出 `ApprovalService` 并合并 `createApprovalIfAbsent` 为单事务写入

- **证据**：`04` §4.4 (`DEF-07`：`user-hub.ts:5619-5627`)、§6.2 切片 2；`04` §6.1（`TST-08`）。
- **目标**：抽出 `ApprovalService`（`resolveApproval`、`finalizeApproval`、`releaseMachineView`、`signalBrowserResume`、`resumeReleasedHandoffs`）；将 `authorized_machine_id` 合并进 `createApprovalIfAbsent` 单条 `INSERT` 消除两步非事务写；补 MCP 审批挂起期间配置变更与 `cancel_previous` 审批清理测试。
- **范围**：`apps/api/src/durable/approval-service.ts`、`repos/approvals.ts`、`user-hub.ts` 与测试。
- **禁止变化**：不改变 48h 超时、`editableFields: []`、`replay: "unsafe"` 防重放、不可变门禁快照、设备角色/绑定校验、`observe` 默认只读交接。
- **验收入口**：`machine-approval.test.ts`、`machine-authorization.test.ts`、`machine-extension-isolation.test.ts`、`browser-takeover.test.ts`、`capabilities-extension.test.ts`、`machine-target.test.ts`。
- **前置依赖**：`DRAFT-P6-01` 完成。
- **回退办法**：零 schema 变更，单 PR `git revert`。

#### `DRAFT-P6-03`：[工程治理 · Phase 6 · Batch 3] 抽出 `HealthService`、修复备份漏扫 `task_runs`、加固会话吊销与解耦 `services/recovery.ts`

- **证据**：`01` G-07 (`DEF-06`)、§3.2（`services/recovery.ts→durable/*`）；`04` §5.2 (`DEF-08`、`DEF-12`)、§6.2 切片 4/5。
- **目标**：抽出 `HealthService` 并统一 `healthDiagnostics` 与 `getSystemStatus` 的调度/模型健康判定；修正 `services/backup.ts:227-268` 同步扫描 `task_runs.memory_import_attachment_refs_json`（补 `TST-08` 单测）；`revokeAllSessions` 主动关闭已连接 `kind:"web"` socket（`DEF-12`）；梳理 `services/recovery.ts` 反向依赖 `durable/*` 的组装关系，让 `UserHub` 保持薄组合根。
- **范围**：`apps/api/src/durable/health-service.ts`、`services/{backup,recovery}.ts`、`user-hub.ts` 与测试。
- **禁止变化**：不破坏 `shiguang-backup-v1` 格式、粘性冻结、`reconcile` 证据冲突 409、未核验禁解冻与脱敏输出。
- **验收入口**：`observability.test.ts`、`system-status.test.ts`、`system-alerts.test.ts`、`recovery-mode.test.ts`、`backup-restore.test.ts`（含新 `task_runs` 用例）、`backup.test.ts`、依赖检查。
- **前置依赖**：`DRAFT-P6-02` 完成。
- **回退办法**：零备份格式变更，单 PR `git revert`。

---

### Phase 7 · Machine 收固、遗留清理与旧入口收回（依赖 Phase 6）

#### `DRAFT-P7-01`：[工程治理 · Phase 7] 加固 Machine RPC 校验、收尾 `console.*` 与 `model-catalog` 断言、收回兼容旧入口

- **证据**：`01` G-05 (`daemon.ts:31-57` 6 处 `as unknown as`)、G-15（`model-catalog.ts` 22 处断言、15 处 `console.*`）；`04` §4.3。
- **目标**：为 `apps/machine/src/daemon.ts` 补齐运行时 RPC 参数校验并清除双重断言；封装 `model-catalog.ts` 目录收窄 helper 并落地生产 `console.*` 规则；确认全仓消费者已迁至 Phase 4 子路径后，按需执行 **Contract** 收回废弃入口；衔接 **`#21`** 清理已证实退役代码与测试归属（**不重复建 `#21` 同类工单**）。
- **范围**：`apps/machine/src/daemon.ts`、`apps/api/src/agent/model-catalog.ts`、经确认零引用的旧出口。
- **禁止变化**：不改变 `protocol.json` / `protocol_p1.json` / `compatibility.json`；**不代替 `#45` 真实 VPS 安装升级验收或 `#46` 公网接管验收**；未证实无历史队列依赖前不得删除 `normalizeLegacyPendingMoment`。
- **验收入口**：`shared/machine.test.ts`、`machine` 全量单测、Linux CI `go-machine`（`go test -race` + 双架构构建）、`installer-sandbox`、全仓统一检查入口。
- **前置依赖**：Phase 6 完成；清理遗留项与既有 `#21` 协调。
- **回退办法**：单 PR `git revert`，不动跨语言协议与签名机制。

---

### Phase 8 · 终验与基线复核（依赖 Phase 7）

#### `DRAFT-P8-01`：[工程治理 · Phase 8] 全仓终验、基线对比报告与例外台账归档

- **证据**：`#51` Q36；`01` §1–5；`00-synthesis-and-roadmap.md` §5。
- **目标**：重跑全量统一检查入口、CI `ci-gate` 与 Playwright 核心旅程（`1440×900`、`960×768`、`375×812`）；输出 Phase 0 (`77a9490`) vs Phase 8 的量化对比（`>600/800/1000` 分桶、运行时环、越层、`as unknown as`、`console.*`、中文注释覆盖率）；逐项登记保留的人工例外与回收理由；验证新维护者/AI 可从 `AGENTS.md` 独立定位规则、入口与测试；明确披露仍归属 `#42`/`#43`/`#45`/`#46`/`#50` 的未验证项。
- **范围**：`docs/governance/phase-8-acceptance-report.md`（及必要文档收口）。
- **禁止变化**：不掩盖任何失败或跳过项；不宣布代替 `#45`/`#46`/`#50` 生产上线验收。
- **验收入口**：全量统一检查 exit 0、CI 全部必需作业与 `ci-gate` green、Playwright 报告、人工验收签字。
- **前置依赖**：Phase 7 完成。
- **回退办法**：终验报告阶段，无生产改动。
