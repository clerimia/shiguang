# 本地检查与 CI 验收

在仓库根目录使用 Node ≥22.12、pnpm 9.15、Git 完整历史，执行 `pnpm install --frozen-lockfile`。浏览器和 Linux 条件见下表。

- 日常反馈用 `pnpm check:quick`。只跑表中前三行，逐项列出其余未执行项。退出 0 只代表快速范围通过。
- 完整检查用 `pnpm check -- --base <可信提交完整SHA>`。有已批准例外时加 `--phase <当前阶段>`。按[逐项基线](BASELINE.md)从维护者确认的最新目标取值。不要把候选 HEAD 当作基准。
- 每项结束后继续检查，最终按命令列出通过、失败及退出码或信号、未执行及原因。完整检查只有全部通过才退出 0。缺基准、缺工具或非 Linux 宿主均返回非零。修复后可先重跑对应命令，再用同一候选和最新可信版本完整复验。

## 本地与 CI 对照

| 本地操作                                                                    | [CI 作业](../../.github/workflows/ci.yml)             | 条件与失败定位                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`                                                         | `format`                                              | 按 Prettier 的文件列表定位                                                                                                                                                                                                                   |
| `pnpm lint`                                                                 | `lint`                                                | 按 ESLint 规则和行号定位                                                                                                                                                                                                                     |
| 各包 `typecheck` 和 `pnpm typecheck:e2e`                                    | `typecheck`                                           | CI 运行 `pnpm typecheck`。本地逐目录运行 Shared、Machine、Web、API，再查 Playwright 配置、报告器、辅助代码和套件                                                                                                                             |
| `pnpm check:architecture --base <SHA>`                                      | `architecture`                                        | 一次比较规模和依赖，核对 JSON 与退出码。查规则、文件、依赖方向及建议。登记或扫描异常用 `pnpm check:baseline -- --base <SHA>` 私下复核，原始全量报告含存量                                                                                    |
| `pnpm test:size`、`test:deps`、`test:baseline`、`test:check`、`test:guards` | `tools`                                               | 包括临时 Git 工程、命令故障模拟、汇总接线、staging、smoke、release 和归档自测及静态守卫                                                                                                                                                      |
| `pnpm --dir <目录> run test`                                                | `test-shared`、`test-machine`、`test-web`、`test-api` | 分别在 `packages/shared`、`apps/machine`、`apps/web`、`apps/api` 执行，合跑可用 `pnpm test`。`pnpm check` 会追加 `--allowOnly=false`，避免非 CI 宿主因聚焦用例漏跑测试。Linux 下 `test-machine` 跳过 Windows PowerShell 专项，见下方补验说明 |
| `pnpm test:installer`                                                       | `installer-sandbox`                                   | Linux、Bash、OpenSSL 及常用 GNU 工具。独立 Node 沙盒补验 workerd 中跳过的签名安装                                                                                                                                                            |
| `pnpm check:go`                                                             | `go-machine`                                          | Linux、Bash、Go 版本见 `apps/machine/go/go.mod`，竞态测试需要 cgo 和 C 编译器。模块校验、vet、race、amd64 和 arm64 静态构建及非空检查                                                                                                        |
| `pnpm test:e2e`、`pnpm test:browser-gate`                                   | `browser`                                             | Linux 先执行 `pnpm exec playwright install --with-deps chromium`。真实核心旅程和 PWA 离线套件之后，在系统临时目录单独制造断言失败，验证脱敏和门禁传导                                                                                        |
| `pnpm build`                                                                | `build`                                               | Machine、Web、Worker dry-run。按首个失败阶段排查，后续阶段不算已验证                                                                                                                                                                         |

非 Linux 宿主可在同一提交的 Linux 独立副本补跑 `pnpm test:installer` 和 `pnpm check:go`，或查对应 Actions 作业。分别记录补验证据，原宿主的未执行状态保持不变。完整绿色结果需在满足全部条件的 Linux 环境执行。

Linux（CI `test-machine` 与本地 WSL Linux）运行 `apps/machine/test/bundle-and-installer.test.ts` 时，会按平台条件跳过 Windows PowerShell 端到端安装与篡改包 SHA-256 拒绝用例（`it.skipIf(process.platform !== "win32")`），以及 `install.ps1` 生成测试中的 `powershell.exe` 语法解析分支。本项目不新增强制 Windows CI 平台或作业。涉及安装脚本、Machine 打包或验收复核时，应在 Windows 宿主补跑 `pnpm --dir apps/machine run test`（或定向复跑 `pnpm --dir apps/machine exec vitest run test/bundle-and-installer.test.ts`），并在验收记录中与 Linux/CI 结果分开登记同一提交 SHA、Windows 环境、执行命令及通过/跳过计数（确认 PowerShell 安装与篡改拒绝用例已实际执行通过），不改写 Linux 运行中的跳过状态，也不附原始日志、本机路径或凭据。

## 可信比较与首次接入

PR 使用事件中的 `pull_request.base.sha`，`main` 推送使用 `before`。CI 分开检出候选和可信提交，使用可信目录的锁文件、依赖、比较器及 Git 历史，从候选目录只读扫描。可信目录安装禁用生命周期脚本。若可信登记含例外，维护者通过仓库 Actions 变量 `CI_GOVERNANCE_PHASE` 指定真实执行阶段。

首次目标没有登记时，维护者在核对[首份清单](https://github.com/clerimia/shiguang/issues/72#issuecomment-8221834870)、比较器和工作流后，可将仓库 Actions 变量 `CI_BASELINE_BOOTSTRAP` 设为 `目标完整SHA:已复核完整SHA`。后者须可从本仓库检出，含登记、`scripts/check-baseline.mjs` 及采集祖先。首次从仅有 P2-04 的版本升级时，CI 直接运行其比较器，检查结构化输出和进程退出码。目标已有登记时忽略该变量。首次集成保留采集历史，待对应 `main` 推送完成后移除变量。目标前进须重新验证。目标缺失、未绑定正确目标、提交不可取或历史不完整均阻止通过。

## 查看结果

[汇总守卫](../../scripts/ci-gate.mjs)逐项比对工作流、`ci-gate.needs` 和必需清单。CI Summary Gate 始终检查 13 个直接依赖，仅接受精确的 `success`。失败、缺失、取消、异常跳过、未知值和损坏载荷均不放行。查看 Actions 摘要后进入对应作业，按表中命令复现。修改作业时同步三处，运行 `pnpm test:guards`。

浏览器使用随机回环端口、临时存储、合成凭据及 mock 模型，详见[隔离测试说明](../../CONTRIBUTING.md#测试)。完整入口和 CI 通过 `SHIGUANG_FULL_E2E=1` 禁止聚焦用例，逐条核对两套共七条既有旅程的精确相对文件、分组与标题唯一性，并要求所有测试均真实通过（拒绝缺失、近似名称、重复、跳过及预期失败，同时保留 CI 重试策略与开发期定向复跑）。定向复跑可单独用 `pnpm exec playwright test e2e/core-flows.spec.ts`，不计完整通过。日志只保留旅程名、位置、状态和失败类别。分享前核对命令输出，仅摘录规则、相对路径、旅程、计数和退出状态，排除凭据、会话、原始响应、私人内容和本机路径。

本地模拟验证守卫判定，远端证据需注明 Actions 运行链接和提交。真实设备、云端恢复、staging 和生产发布另按[演练与发布流程](../runbooks/release-and-rollback.md)执行。撤回统一入口时同步撤回新增作业、对应 `needs`、守卫清单和自测接线，恢复原有 Linux 命令和守卫执行位置，复验原分阶段 CI。保留独立扫描器、收缩后的登记及隔离浏览器套件。
