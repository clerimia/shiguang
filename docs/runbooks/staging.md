# 独立 Staging 与自动预发布运行手册

关联工单：`#44`（`[P0] 独立 Staging 与自动预发布`）

---

## 1. 环境隔离矩阵（Staging vs Production）

| 资源维度         | Production（默认顶层）      | Staging（`env.staging`）            | 隔离保障                                                            |
| ---------------- | --------------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| Worker 名称      | `shiguang-api`              | `shiguang-api-staging`              | `staging-guard.mjs` 禁止同名及路由重叠                              |
| Durable Object   | `USER_HUB` (`shiguang-api`) | `USER_HUB` (`shiguang-api-staging`) | Worker 独立命名空间；禁止指向生产 `script_name`                     |
| R2 存储桶        | `shiguang-media`            | `shiguang-media-staging`            | 禁止复用生产 `bucket_name` / `preview_bucket_name`                  |
| 密钥与口令       | 生产 Environment Secrets    | `staging` Environment Secrets       | 独立口令、会话密钥、数据加密密钥；支持传入生产 SHA-256 指纹校验防重 |
| 外发通知         | 飞书 / Web Push（若已配置） | `DISABLE_OUTBOUND_DELIVERY=true`    | 飞书强制 `dryRun`、Web Push 跳过外发                                |
| 付费模型         | 用户配置的真实模型          | `DISABLE_PAID_MODELS=true`          | 屏蔽外部模型密钥读取与远程付费调用                                  |
| 日常节律         | `sys_*` 定时自动触发        | `DISABLE_AUTO_RHYTHM=true`          | `TaskScheduler` 跳过系统节律入队与执行                              |
| 公开分享         | 由生产配置决定              | `PUBLIC_SHARE_ENABLED=false`        | 默认关闭公网分享                                                    |
| 个人 VPS Machine | 生产配对凭据                | 无默认 Machine 凭据                 | Staging 不接入正式 VPS                                              |

---

## 2. 共享额度与额外费用核实

- **Cloudflare Workers / Durable Objects / R2**：
  - `shiguang-api-staging` 与 `shiguang-media-staging` 共享同一 Cloudflare 账号的免费额度或账单配额（R2 免费层 10 GB 存储 / 月度读写配额；DO SQLite 计费按请求与存储量）。
  - Staging 默认开启 `DISABLE_OUTBOUND_DELIVERY=true`、`DISABLE_PAID_MODELS=true`、`DISABLE_AUTO_RHYTHM=true` 与 `PUBLIC_SHARE_ENABLED=false`，避免空闲定时唤醒、自动化 LLM 推理、外部搜索与消息外发产生额外费用或触发共享额度耗尽。
  - **禁止擅自启用付费服务或直接执行云端部署**：所有云端账号配置（创建 `shiguang-media-staging` R2 桶、配置 GitHub Environments Secrets）与真实模型验证均需维护者显式授权后方可启用。

---

## 3. GitHub Actions 分级触发与保护（`.github/workflows/staging.yml`）

1. **普通 PR 零凭据隔离**：`staging.yml` 不监听 `pull_request` / `pull_request_target`，且 `workflow_run` 明确要求 `github.event.workflow_run.event == 'push'`、`head_branch == 'main'`、`conclusion == 'success'`。普通 PR 无法访问任何云端或 Staging 凭据。
2. **自动预发布（`environment: staging`）**：
   - `main` 分支 `CI` 工作流全部通过（`ci-gate` 成功）后自动触发。
   - 执行隔离门禁（`node scripts/staging-guard.mjs --mode auto --check-env`）→ 构建并记录提交 SHA 与产物 SHA-256 摘要 → 部署 `env.staging` → 写入独立密钥 → 执行冒烟验证（`node scripts/staging-smoke.mjs`）。
3. **受保护真实验收入口（`environment: staging-real`）**：
   - 仅支持维护者在 `main` 上手动触发 `workflow_dispatch`（`mode=real-verification`），并在 GitHub Repository Environments 中为 `staging-real` 配置**必需人工审批（Required Reviewers）**。
   - 仍由 `staging-guard.mjs --mode real --check-env` 强制校验 Worker/DO/R2/URL/密钥与生产隔离，仅通过部署时 `--var` 覆盖放开外发/模型/节律开关以完成受控端到端验收。

---

## 4. 本地验证命令（无需云端凭据）

```bash
# 1. Staging 安全开关集成测试（API + DO）
pnpm --filter @shiguang/api exec vitest run test/staging-safety.test.ts

# 2. Staging 隔离守卫与冒烟测试套件（含失败模拟）
node --test scripts/staging-guard.test.mjs scripts/staging-smoke.test.mjs

# 3. 校验本地 wrangler.jsonc 与 staging.yml 隔离策略
node scripts/staging-guard.mjs --mode auto

# 4. Dry-run 验证 Staging Worker 打包与绑定配置
pnpm --filter @shiguang/machine build
pnpm --filter @shiguang/web build
pnpm --filter @shiguang/api exec wrangler deploy --env staging --dry-run --outdir dist-staging
```
