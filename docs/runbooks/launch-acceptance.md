# 首次生产上线验收运行手册与取证模板

关联总规格：`#19`（`[P0] 首次生产上线与持续升级`）
关联工单：`#45`（Go Machine 真实 VPS 验收）、`#46`（浏览器公网人工接管验收）、`#50`（首次生产上线验收）

> **当前结论：阻塞发布（BLOCKED）**
> 本手册不授权部署生产、发布 Tag、连接真实 VPS、操作真实飞书或使用生产账号。本地单测、Miniflare 集成测试、模拟设备、Playwright 模拟与合成演练结果**不能**替代云端、真机、真实飞书和真实模型取证。任何 P0 缺证据即阻塞上线。

---

## 1. 候选版本锁定

所有 10 项放行证据及补充 P0 核验必须针对**同一个候选版本**采集，严禁混用不同分支、提交或构建产物的结果。

| 字段          | 取值规则                                                                 | 当前状态 |
| ------------- | ------------------------------------------------------------------------ | -------- |
| `version`     | 严格语义化 Tag `vX.Y.Z`（如 `v1.0.0`）                                   | `not_run` |
| `commitSha`   | 40 位完整 Git 提交哈希                                                   | `not_run` |
| `artifactSha256` | `node scripts/candidate-digest.mjs apps/api/dist` 输出（与 staging 核对一致） | `not_run` |
| `environment` | 实际验收环境名（如 `isolated-staging`、`staging-real`）                  | `not_run` |
| `evaluatedAt` | 运行器/取证时 ISO-8601 时间（不超过 24 小时，不得为未来时间）            | `not_run` |

---

## 2. 状态枚举与放行规则

- `passed`：已按预期在指定候选与环境完成实测，且附脱敏后的私密证据引用（`evidenceRef`）。
- `failed`：实测与预期不符，**阻塞发布**。
- `not_run`：缺少授权环境、真实凭据、真机或人工审批尚未执行，**阻塞发布**。
- `disabled`：仅限未放行的 P1 入口（`virtualDesktop`、`sshInstall`），须确认入口保持关闭且记录限制。

`scripts/release-guard.mjs verify-release` 强制执行以下门禁：
- `backupManifest.bucketName` 必须匹配生产 `wrangler.jsonc` 中的独立 `BACKUP_BUCKET`，且不得与 `MEDIA` 桶同名。
- `acceptance.checks` 中全部 15 个 P0 键均须为 `passed`，且 `version` / `commitSha` / `artifactSha256` / `environment` 一致，`expected`、`actual`、`evidenceRef` 均非空。
- `acceptance.checks.recovery` 必须记录 `0 <= rpoSeconds <= 86400`（24 小时 RPO）与 `0 <= rtoSeconds <= 7200`（2 小时 RTO）。
- `acceptance.virtualDesktop` 与 `acceptance.sshInstall` 只允许 `disabled` 或 `passed`。

---

## 3. 十项上线验收与 P0 补充核验清单

| 门禁键 | 对应要求 | 预期结果 | 实测结果 | 当前状态 | 证据引用（私密脱敏） |
| --- | --- | --- | --- | --- | --- |
| `importRestart` | 1. 导入重启权限 | 导入后经真实实例重启，权限与源数据边界不漂移 | 待隔离环境实测 | `not_run` | 待填写 |
| `deviceIsolation` | 2. 两台设备授权隔离 | 双真实/隔离设备间，无授权设备零 RPC，重连/角色变更后不越权 | 待实测（已有双模拟 WSS 测试） | `not_run` | 待填写 |
| `shareRevocation` | 3. 分享撤销竞态 | 创建/撤销并发与缓存刷新后，已撤销分享立即失效、旧版本不复活 | 待隔离环境与真实浏览器核验 | `not_run` | 待填写 |
| `pinnedDelivery` | 4. 交付版本固定 | 多版本发布后，历史任务回执与下载/引用始终固定到原版本 | 待隔离环境复核（已有 API/Web 单测） | `not_run` | 待填写 |
| `modelOutage` | 5. 模型跨周期故障 | 跨日/跨调度周期故障期间暂停失控调用，恢复后仅按预期继续 | 待真实模型与跨周期实测 | `not_run` | 待填写 |
| `recovery` | 6. 灾备恢复（RPO≤24h / RTO≤2h） | 从独立 `BACKUP_BUCKET` 恢复至全新空库与空目标桶，对账、解冻并计时 | 待真实云端 PITR 与独立桶演练 | `not_run` | 待填写 |
| `signedDeviceAndTakeover` | 7. 签名真机与公网接管（#45/#46） | 正式签名 Go 二进制装机 + 公网浏览器接管与单次交还 | 待授权 VPS 与真机执行 | `not_run` | 待填写 |
| `feishu` | 8. 真实飞书主人私聊 | 入站身份校验、出站重试与死信隔离在真实私聊闭环验证 | 待隔离飞书应用授权 | `not_run` | 待填写 |
| `approvedRollback` | 9. 批准发布与回滚演练（#49） | 受保护 GitHub Environment 审批通过，回滚仅回退兼容代码不回退数据 | 待 GitHub 受保护环境实测 | `not_run` | 待填写 |
| `operationsPrivacy` | 10. 运维监控与隐私脱敏（#47/#48） | 系统状态如实反映未知/降级；日志与公开证据不含密钥/画面/输入 | 待隔离环境核验 | `not_run` | 待填写 |
| `offlineReplay` | 离线补传与媒体保留（#23） | 弱网/离线捕获与版本升级后文字和媒体均保留且不误发 | 待真机浏览器验证 | `not_run` | 待填写 |
| `clientUpgrade` | 旧页面跨版本升级（#23） | 旧缓存前端遇新 API（426/preloadError）平滑提示更新不丢草稿 | 待真实 Staging 跨版本验证 | `not_run` | 待填写 |
| `approval` | 关键高风险审批挂起 | 受限 MCP/协管高危操作挂起确认、拒绝/过期/重启后不误执行 | 待隔离环境复核 | `not_run` | 待填写 |
| `realModel` | 真实模型行为 | 真实供应商连通、工具调用、预算提醒与故障分类准确 | 待授权真实模型密钥 | `not_run` | 待填写 |
| `productionNoMock` | 生产禁用 Mock | `APP_ENV=production` 时拒绝 `mock` 回退，缺失或失效时引导修复 | 待预发布核验（已有单测） | `not_run` | 待填写 |

P1 可选能力：
- `virtualDesktop`（#42）：`disabled`（未放行，入口保持关闭）
- `sshInstall`（#43）：`disabled`（未放行，入口保持关闭）

---

## 4. #45 Go Machine 真实 VPS 验收取证步骤（须先获主机授权）

> **前置授权**：必须由主人提供隔离的 Linux VPS（非生产业务机）、对应架构的正式签名 Go 发行包及一次性安装会话。未获授权禁止连接任何主机。

1. **环境与安装记录**：记录 VPS 架构（`amd64`/`arm64`）、发行版/内核版本、是否预装 Node.js/Go（预期：**无需安装**）。
2. **签名校验与装机**：
   - 使用正式签名校验安装脚本与二进制；额外执行一次**篡改签名/错误校验和**负例，确认拒绝安装且不伪报成功。
   - 以非特权用户及 `systemd` 服务启动守护进程，确认经反向 WSS 握手与定向工作区探测后 Web 才显示在线。
3. **后台任务与显式交付**：
   - 在绑定工作区执行读写、无副作用命令（如生成文本摘要与校验和），并显式发布私有交付。
   - 在 Web 端核对交付版本、`source_machine_id` 与来源路径。
4. **维护周期验证**：
   - 主机重启后自动回连，工作区文件持久保留。
   - 同机重装不换绑新设备身份。
   - 空闲状态下完成平滑升级；注入健康检查失败场景确认自动回滚至上一可用版本。
   - 卸载守护进程后确认用户工作区内容保留。
5. **离线与故障负例**：主动停止服务/断网，确认 Web 如实显示离线或降级，不伪报成功；恢复后正常回连。
6. **脱敏证据保存**：将终端摘要、systemd 状态（隐去 IP、主机名、Token、路径用户名）及时间戳存入仓库外受保护介质，记录 `evidenceRef`。

---

## 5. #46 浏览器公网人工接管验收取证步骤（须先获账号与域名授权）

> **前置授权**：在获授权的隔离 VPS 与隔离测试账号上使用公网预发布域名操作；全程使用无敏感数据的测试页面。

1. **Chat 与 Task 双入口发起**：分别从主对话（Chat）与任务详情（Task）打开目标浏览器任务并触发接管。
2. **只读与暂停核验**：
   - 只读观察模式下验证不能注入键鼠输入。
   - 主动接管后验证设备侧自动化**实际暂停**，不会与人工操作抢占。
3. **异常与竞态覆盖**：
   - 执行页面断线、浏览器刷新、会话过期重新认证、显式交还、取消接管、重复点击交还。
   - 核对原任务**仅恢复一次**且**未切换至其他设备**。
4. **移动端与桌面端**：分别记录至少 1 台桌面端与 1 台移动端真机的实测结果（不可用模拟替代真机）。
5. **零敏感信息审计**：检查运行记录、Worker 日志与拟归档证据，确认**不含**页面截图/录屏、键盘输入内容、验证码、Cookie、Session 或任何身份凭据。

---

## 6. 公开脱敏结论与私密证据分离

- **公开结论**：通过 `scripts/release-archive.mjs` 仅输出 `version`、`commitSha`、协议范围、最低 Go 客户端版本、Schema 兼容范围及门禁 pass/fail，禁止写入自由文本、实例标识、桶名或日志片段。
- **私密证据**：`RELEASE_EVIDENCE_JSON`、`ROLLBACK_PLAN_JSON`、备份清单、计时日志、真机与飞书验收记录保存在仓库外受保护介质中，通过受保护 GitHub `production` Environment 审批后以标准输入传入 `scripts/release-guard.mjs`。
- **最终上线动作**：只有当本手册第 3 节全部 15 项 P0 均为 `passed`、`scripts/release-guard.mjs verify-release` 返回 exit 0、且主人另行书面批准生产部署后，才可执行正式发布。
