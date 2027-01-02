# Release Tag、生产审批与安全回滚运行手册

关联工单：`#49`（`[P0] Release Tag、生产审批与安全回滚`）

> **当前状态说明**：截至本次文档创建，拾光尚无历史正式生产版本，亦未执行任何云端生产部署或正式 Tag 推送。本文所有校验与回滚演练均基于隔离的合成样本（`drill: true`），绝不虚构生产记录。

---

## 1. 分支与 Release Tag 保护

1. **`main` 分支保护**：要求 PR 合并并通过 `CI Summary Gate`（`ci-gate`）、核心 E2E 与迁移验证；禁止强推与删除。
2. **正式 Tag 保护（`vX.Y.Z`）**：仅允许维护者创建符合严格语义化版本 `^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$` 的 Tag（拒绝 `latest`、`v01.0.0`、`v1.0.0-rc1`）。
3. **两阶段零凭据审批隔离（`.github/workflows/release.yml`）**：
   - **Stage 1（`pre-release-verify`）**：不绑定 `production` Environment，不读取任何生产密钥，完成版本格式、门禁自检与候选产物摘要校验。
   - **Stage 2（`deploy-production`）**：绑定受保护的 GitHub `production` Environment（配置 Required Reviewers）；**在主人显式批准前不授予任何生产凭据**。

---

## 2. 发布前强校验（Fail-Closed）

Staging 和正式构建分别运行 `node scripts/candidate-digest.mjs apps/api/dist-staging` 和 `node scripts/candidate-digest.mjs apps/api/dist`，比较 Worker 模块及全部 Web 文件的相对路径和内容摘要。排除 Worker 的说明文件和源映射。若摘要不同，停止并调查构建差异。

将核验过的候选 JSON 私下存入 GitHub `production` 环境的 `RELEASE_EVIDENCE_JSON`，回滚计划使用 `ROLLBACK_PLAN_JSON`。正式流程只接受受保护 Tag，手动触发时也必须选中该 Tag 并填写相同版本。审批后通过标准输入校验，公开日志只报告结果。缺少环境保护、证据或必要检查时停止。当前工作流只执行放行检查，不执行生产部署。

本地核对可从可信构建分别设置 `RELEASE_VERSION`、`RELEASE_COMMIT`、`RELEASE_DIGEST` 后运行 `node scripts/release-guard.mjs verify-release --evidence <private-evidence.json>`。仅隔离演练可在不设置这些变量时用 `drill: true` 和 `--now <ISO时间>`。正式流程采用运行器时间，拒绝未来或超过 24 小时的记录。

1. **同一提交与产物摘要**：Tag、`ciGate`、`e2e`、`migration`、`stagingSmoke` 的 `commitSha` 完全一致，且 `stagingSmoke.artifactSha256` 与构建产物摘要一致。
2. **必需检查新鲜且通过**：`ciGate`、`e2e`、`migration`、`stagingSmoke` 均为 `success` 且在有效期（默认 24h）内。
3. **环境差异无泄露**：`targetWorkerName` / `targetBucketName` 严格匹配生产 `wrangler.jsonc`，不含 `staging` 资源名、无未批准 `unexpectedKeys`、无明文密钥写入 `vars`。
4. **有效恢复点与备份清单**：`backupManifest` 必须存在、`verified === true`、含有效 SHA-256 校验和、位于独立备份桶（非 `shiguang-media`），且在新鲜窗口（默认 24h）内。

---

## 3. 冒烟失败、安全停止与回滚边界

`node scripts/release-guard.mjs evaluate-rollback --plan <rollback-plan.json>` 判定回滚安全性。**绝不自动倒退持久化数据（SQLite / R2）**：

| 场景                                                           | 判定                           | 处理方式                                                         |
| -------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------- |
| 冒烟失败 + 兼容目标版                                          | `safe_stop_and_offer_rollback` | 立即停止继续发布，保留当前持久化数据，允许仅回退兼容代码版本     |
| Durable Object 类绑定变更（`doClassChanged`）                  | **拒绝回滚**                   | `requires_do_migration_or_maintenance`，需维护窗口迁移或前向修复 |
| 业务库版本超前（`dbBusinessVersion > targetBusinessVersion`）  | **拒绝回滚**                   | 禁止旧代码读写新结构，需前向修复（forward-fix）                  |
| 运行时表超前（`dbRuntimeVersion > targetRuntimeVersion`）      | **拒绝回滚**                   | `pi_durable_schema` 不可逆退回，需前向修复                       |
| 已升级 Go 客户端协议越界（如客户端 `v3` vs 目标服务端 `1..2`） | **拒绝回滚**                   | 避免回退后导致活跃设备断连或协议拒绝，需前向修复                 |

---

## 4. 公开版本档案与私密运维证据分离

- **公开版本档案**（通过 `node scripts/release-archive.mjs --input <summary.json>` 生成）：仅允许包含 `version`、`commitSha`、协议范围（如 `1..2`）、最低 Go 客户端版本、Schema 兼容范围及脱敏门禁结论（`pass`/`fail`）。只接受规范的最低客户端版本和完整的兼容范围，禁止自由文本备注。
- **私密保管内容**：实例标识、Cloudflare Account ID、R2 桶名、备份恢复清单、原始日志与验证凭据均保存在仓库之外的受保护介质中，绝不写入公开 Release Notes 或 CI 产物。

---

## 5. 本地演练命令（无生产凭据）

```bash
# 运行发布门禁、回滚兼容性演练与公开档案脱敏测试
node --test scripts/release-guard.test.mjs scripts/release-archive.test.mjs

# 校验 .github/workflows/release.yml 审批门禁结构
node scripts/release-guard.mjs check-workflow --workflow .github/workflows/release.yml
```
