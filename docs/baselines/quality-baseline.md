# 工程质量基线与分阶段 CI 说明

- **基线提交**：`7de32861a38f290535f9765f527032af1ef2c7fc`（`feat/spec-19-launch-readiness`）
- **关联工单**：`#20`（`[P0] 建立工程质量基线与分阶段 CI`）
- **采集环境**：Windows (`win32`, PowerShell 5.1)、Node `v24.21.0`、pnpm `9.15.0`、Go `go1.27.5 windows/amd64`、WSL2 `ubuntu-noble`（用于 Linux 安装沙盒；Go 竞态运行时在 CI `ubuntu-latest` 执行）。
- **前置安装**：从干净工作区执行 `pnpm install --frozen-lockfile`，解析并链接 5 个 workspace、522 个包，耗时 **91.8s**（总命令耗时 `96s`），退出码 `0`，无需任何生产密钥或 `.dev.vars`。

---

## 1. 干净基线检查结果与耗时

以下全部命令均在未修改任何业务代码、未跳过任何既有失败的前提下单独执行并计时：

| 检查项                       | 命令                                                                                               | 退出码 | 耗时                  | 结果摘要                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------- | ------ | --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 依赖安装                     | `pnpm install --frozen-lockfile`                                                                   | `0`    | `91.8s`               | 522 packages，锁文件校验通过                                                                                         |
| 格式检查                     | `pnpm format:check`                                                                                | `1`    | `63.22s` (`63215 ms`) | **失败**：46 个文件存在 Prettier 格式差异                                                                            |
| ESLint                       | `pnpm lint`                                                                                        | `0`    | `53.99s` (`53986 ms`) | **通过**：0 errors                                                                                                   |
| TypeScript                   | `pnpm typecheck`                                                                                   | `0`    | `61.28s` (`61276 ms`) | **通过**：4 个 workspace (`shared` / `machine` / `api` / `web`) 均通过                                               |
| 单元测试 (`shared`)          | `pnpm --filter @shiguang/shared test`                                                              | `0`    | `15.32s` (`15316 ms`) | **通过**：2/2 files，23/23 tests passed（Vitest `4.07s`）                                                            |
| 单元测试 (`machine`)         | `pnpm --filter @shiguang/machine test`                                                             | `1`    | `46.51s` (`46508 ms`) | **失败**：5/6 files passed，1/6 failed；28/29 tests passed，1 timed out                                              |
| 单元测试 (`web`)             | `pnpm --filter @shiguang/web test`                                                                 | `0`    | `28.28s` (`28275 ms`) | **通过**：20/20 files，122/122 tests passed（Vitest `22.55s`）                                                       |
| 集成测试 (`api`)             | `pnpm --filter @shiguang/api test`                                                                 | `1`    | `76.60s` (`76599 ms`) | **失败**：31/32 files passed，1/32 failed；300 passed，1 failed，1 skipped                                           |
| 安装沙盒测试                 | `pnpm --filter @shiguang/api exec vitest run --root ../.. apps/api/test/machine-installer.test.ts` | `0`    | `9.69s` (`9692 ms`)   | **通过**：1/1 file，16/16 tests passed（含 WSL Linux 沙盒 `5967 ms`）                                                |
| Go 模块校验 (`GOOS=linux`)   | `go mod verify`                                                                                    | `0`    | `3.57s` (`3571 ms`)   | **通过**：`all modules verified`                                                                                     |
| Go 静态检查 (`GOOS=windows`) | `go vet ./...`                                                                                     | `1`    | `69.74s` (`69744 ms`) | **失败**（宿主差异）：Windows 缺少 `syscall.O_DIRECTORY`                                                             |
| Go 静态检查 (`GOOS=linux`)   | `GOOS=linux go vet ./...`                                                                          | `0`    | `19.05s` (`19054 ms`) | **通过**：针对 Linux 目标平台 0 警告                                                                                 |
| Go 竞态测试 (`GOOS=windows`) | `go test -race ./...`                                                                              | `1`    | `98.09s` (`98092 ms`) | **失败**（宿主差异）：`exec.go` / `files.go` / `pair.go` 依赖 Linux syscall；需在 Linux `ubuntu-latest` 执行         |
| Go 双架构编译 (`amd64`)      | `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath`                                         | `0`    | `27.56s` (`27558 ms`) | **通过**：输出 `11,415,465` bytes                                                                                    |
| Go 双架构编译 (`arm64`)      | `CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath`                                         | `0`    | `9.98s` (`9984 ms`)   | **通过**：输出 `10,594,185` bytes                                                                                    |
| 构建与 Worker 试打包         | `pnpm build`                                                                                       | `0`    | `33.07s` (`33070 ms`) | **通过**：Machine bundle `45,818` bytes；Web 71 files (`2.08s`)；Wrangler dry-run `6260.15 KiB` / gzip `1262.23 KiB` |

---

## 2. 既有失败详单（未掩盖、可复现）

### 2.1 `pnpm format:check`（46 个文件未格式化）

`prettier --check .` 以退出码 `1` 失败，报告 46 个文件未按 `.prettierrc.json` 格式化：

- `apps/api/src/agent/`: `machine-policy.ts`, `machine-target.ts`, `pi-extension.ts`, `pi-providers.ts`, `prompts.ts`
- `apps/api/src/durable/`: `artifact-publication.ts`, `artifact-shares.ts`, `first-meeting.ts`, `machine-visual-relay.ts`, `repos/tasks.ts`, `user-hub.ts`
- `apps/api/src/http/`: `artifact-download.ts`, `middleware.ts`, `routes/auth.ts`, `routes/machine.ts`, `routes/settings.ts`, `routes/share.ts`
- `apps/api/src/services/`: `model-availability.ts`, `model-runtime.ts`, `profile.ts`
- `apps/api/test/`: `artifact-publication.test.ts`, `artifact-sharing.test.ts`, `first-meeting.test.ts`, `machine-authorization.test.ts`, `machine-target.test.ts`
- `apps/web/src/`: `components/ArtifactLink.tsx`, `components/ArtifactPreview.tsx`, `components/ArtifactShareDialog.tsx`, `components/stream/NewMomentSheet.tsx`, `components/stream/useMomentDraft.ts`, `components/use-artifact-source.ts`, `lib/artifact-api.ts`, `lib/machine-onboarding-session.ts`, `lib/moment-stream-store.ts`, `pages/ArtifactDetailPage.tsx`, `pages/ArtifactsPage.tsx`, `pages/MomentStreamPage.tsx`, `pages/RoutineDetailPage.tsx`, `pages/settings/machineCommands.ts`, `pages/settings/MachineInstallationDialog.tsx`, `pages/WelcomePage.tsx`, `test/artifact-versions.test.tsx`, `test/welcome.test.tsx`, `test/ws-frame-router.test.ts`
- `packages/shared/src/`: `contracts.ts`, `profile.ts`

### 2.2 `pnpm --filter @shiguang/api test`（1 个行为失败，1 个预期环境跳过）

- **失败用例**：`apps/api/test/artifact-publication.test.ts` → `artifact publication > broadcasts after commit and leaves the snapshot intact if notification fails`（耗时 `237 ms`）
  - **现象**：测试断言 `publishArtifact(...)` 在 `deps.broadcast` 抛出 `Error("broadcast failed")` 时应 reject，但实际返回已提交对象 `{ artifact, revision, isNew: true }`。
  - **代码位置**：`apps/api/src/durable/artifact-publication.ts` 第 137 行包裹了 `try { await broadcast(...); } catch { /* Reconnect reloads the committed snapshot. */ }`，吞掉了广播异常，与现有测试契约冲突（交由 `#29` 修复，本基线不改业务逻辑）。
- **环境跳过说明**：`apps/api/test/machine-installer.test.ts` 中的 `installs only authenticated releases in a private Linux sandbox` 在 `workerd`（`typeof WebSocketPair !== "undefined"`）下跳过；在独立 Node 进程运行该文件时 16/16 全部执行并通过（`9692 ms`）。

### 2.3 `pnpm --filter @shiguang/machine test`（Windows 宿主下 1 个测试超时）

- **失败用例**：`apps/machine/test/bundle-and-installer.test.ts` → `Installer script generators > refuses Go or unknown systemd ownership before pairing`（`15026 ms`，超出 `apps/machine/vitest.config.ts` 的 `15000 ms` 默认超时）。
  - **根因**：该用例在单个 `it(...)` 内串行拉起 16 次 `Git\bin\bash.exe -s` 子进程，Windows MSYS2 进程启动开销累计超过 15 秒；Linux CI (`ubuntu-latest`) 下无 MSYS2 开销。

### 2.4 Go 客户端在 Windows 宿主的平台限制

- `apps/machine/go` 为无 CGO 的 Linux 客户端，源码（`exec.go`、`files.go`、`pair.go`）直接调用 `syscall.O_DIRECTORY`、`syscall.SysProcAttr.Setpgid`、`syscall.Kill`、`syscall.Stat_t`、`syscall.O_NOFOLLOW`。
- 在 Windows 原生环境下执行 `go vet ./...` / `go test -race ./...` 会因缺少上述 Linux syscall 编译失败；在 Windows 上指定 `GOOS=linux` 可通过 `go mod verify`、`go vet ./...` 与 `amd64`/`arm64` 双架构静态编译；`go test -race ./...` 需在 Linux 宿主机（CI `ubuntu-latest`）运行。

---

## 3. 分阶段并行 CI 设计（`.github/workflows/ci.yml`）

将原有单体 `Verify` 作业拆分为 10 个独立并行作业 + 1 个严格汇总门禁（`ci-gate`）：

1. **Stage 1（并行独立报告，不因格式失败而跳过业务/构建检查）**：
   - `format`：`pnpm format:check`
   - `lint`：`pnpm lint`
   - `typecheck`：`pnpm typecheck`
   - `test-shared`：`pnpm --filter @shiguang/shared test`
   - `test-machine`：`pnpm --filter @shiguang/machine test`
   - `test-web`：`pnpm --filter @shiguang/web test`
   - `test-api`：`pnpm --filter @shiguang/api test`（使用 `apps/api/vitest.config.ts` 内置合成测试绑定与 `LLM_PROVIDER=mock`，无需生产密钥）
   - `installer-sandbox`：在 Node + bash 沙盒运行 `apps/api/test/machine-installer.test.ts`（临时 RSA 密钥对 + fake systemd/curl）
   - `go-machine`：在 `apps/machine/go` 运行 `go mod verify`、`go vet ./...`、`go test -race ./...` 与 `linux/amd64` + `linux/arm64` 双架构静态编译校验
   - `build`：依次执行 `@shiguang/machine build`、`@shiguang/web build`、`@shiguang/api build`（`wrangler deploy --dry-run --outdir dist`）
2. **缓存与隔离策略**：
   - Node/pnpm 作业全部使用 `pnpm/action-setup@v4`（`9.15.0`）+ `actions/setup-node@v4`（`.nvmrc` + `cache: pnpm` + `cache-dependency-path: pnpm-lock.yaml`）+ `pnpm install --frozen-lockfile`，缓存按 `runner.os`、Node 版本与 `pnpm-lock.yaml` 哈希隔离。
   - Go 作业使用 `actions/setup-go@v5`（`go-version-file: apps/machine/go/go.mod` + `cache-dependency-path: apps/machine/go/go.sum`），缓存按 `runner.os`、Go 版本与 `go.sum` 哈希隔离。
   - 不引用任何 `secrets.*`，不上传或缓存 `.wrangler/`、`.dev.vars` 或用户数据。
3. **Stage 2（严格汇总门禁 `ci-gate`）**：
   - `needs` 显式列出全部 10 个 Stage 1 作业并设置 `if: always()`。
   - 首先运行 `node --test scripts/ci-gate.test.mjs` 自检门禁逻辑与工作流接线，随后执行 `node scripts/ci-gate.mjs` 校验 `CI_NEEDS_JSON`（来自 `${{ toJSON(needs) }}`）。
   - **严格放行规则**：仅当全部必需作业均存在于 `needs` 且 `result === "success"`，同时 `.github/workflows/ci.yml` 中所有非门禁作业都已接入 `ci-gate.needs` 时退出 `0`；任何 `failure`、`cancelled`、`skipped`、`missing`、畸形 JSON 或工作流漂移均退出 `1` 并定位具体失败作业。

---

## 4. 汇总门禁验证证据（成功与故意失败模拟）

本地执行 `node --test scripts/ci-gate.test.mjs`（共 8 个用例，覆盖工作流无密钥/缓存/接线检查、全部成功放行、单作业失败、取消、异常跳过、必需作业缺失、非法 JSON、工作流 `needs` 漂移）：

- **自检测试套件**：`node --test scripts/ci-gate.test.mjs` → **8/8 passed**
- **成功放行 CLI 模拟**：
  - 输入：10 个必需作业全部为 `{"result":"success"}`
  - 输出：`[ci-gate] PASS: all 10 required jobs succeeded.`（exit `0`）
- **故意失败 CLI 模拟**（`test-api: skipped`、`go-machine: cancelled`、`build` 缺失）：
  - 输出（exit `1`）：
    ```text
    [ci-gate] FAIL:
      - test-api [skipped]: job ended with "skipped" (expected "success")
      - go-machine [cancelled]: job ended with "cancelled" (expected "success")
      - build [missing]: required job missing from needs
    ```
