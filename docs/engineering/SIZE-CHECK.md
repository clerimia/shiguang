# 生产文件规模检查与复杂度统计

本文说明 `scripts/check-size.mjs`（`pnpm check:size`）的命令用法、统计口径、输出格式与退出状态。阈值与治理原则以 [通用工程规范 §4](./STANDARDS.md#4-生产代码规模预算) 为唯一权威出处。

> **边界说明**：本工具只负责**测量、分级与现状报告**，不建立正式豁免基线（P2-04），也未接入必需 CI 作业（P2-06）。AST 复杂度指标目前仅采集分布，不触发硬拦截。

---

## 1. 常用命令

```bash
# 默认检查模式：发现 >800 行文件时退出码为 1，仅提醒（601–800 行）退出码为 0
pnpm check:size

# 现状报告模式（建立正式基线前查看存量）：无扫描/解析错误时退出码为 0
pnpm check:size -- --mode report

# 机器可读 JSON 输出（供 P2-04 / P2-06 消费；请勿把临时报告提交进仓库）
pnpm check:size -- --mode report --format json

# 扫描指定目录或 workspace（用于合成样例与测试）
pnpm check:size -- --root /path/to/repo --workspaces apps/web,apps/api --format json

# 运行工具自测（Node 内置 test runner）
pnpm test:size
```

---

## 2. 退出状态与错误语义

| 退出码 | 含义                                                                                  |
| -----: | ------------------------------------------------------------------------------------- |
|    `0` | `check` 模式下无超限文件（正常或仅 `601–800` 行提醒），或 `report` 模式下无执行错误。 |
|    `1` | `check` 模式下检出 `>800` 物理行的文件（`801–1000` 或 `>1000` 档）。                  |
|    `2` | 参数错误、根目录/workspace/`src` 缺失、目录或文件读取失败、TypeScript 语法解析错误。  |

任何扫描、读取或解析错误在 `check` 与 `report` 模式下**均返回退出码 `2` 且 `status: "error"`**，不会伪报通过。

---

## 3. 统计口径与规则 ID

### 3.1 物理行数

- 范围：`apps/web/src`、`apps/api/src`、`apps/machine/src`、`packages/shared/src` 内的 `.ts` / `.tsx` 生产文件。
- 计行：包含注释与空行；将 `CRLF` / `CR` 统一规范化为 `LF`；文件末尾单个换行符不额外计行；空文件计为 `0` 行。

| 物理行数   | `tier`                 | `level`      | `ruleId`                  |
| ---------- | ---------------------- | ------------ | ------------------------- |
| `≤600`     | `normal`               | `normal`     | `SIZE_OK`                 |
| `601–800`  | `warn`                 | `warn`       | `SIZE_WARN_601_800`       |
| `801–1000` | `block_new`            | `over_limit` | `SIZE_BLOCK_NEW_801_1000` |
| `>1000`    | `priority_remediation` | `over_limit` | `SIZE_PRIORITY_GT_1000`   |

### 3.2 排除分类（`exclusions[].category`）

| 分类                  | 命中范围                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `test`                | `test/`、`tests/`、`__tests__/`、`e2e/` 目录，以及 `*.test.*` / `*.spec.*` 文件。              |
| `generated`           | `<workspace>/src/**/generated/**`（如 `apps/api/src/generated/machine-bundle.ts`）。           |
| `config`              | 仓库根目录或 workspace 根目录的 `*.config.{ts,tsx}`。                                          |
| `go`                  | `apps/machine/go/**/*.go` 等 Go 源码。                                                         |
| `build_or_deps`       | `node_modules/`、`dist/`、`.wrangler/`、`coverage/`、`.git/`、`.claude/`（记录目录，不深入）。 |
| `declaration`         | `*.d.ts` / `*.d.tsx` / `*.d.mts` / `*.d.cts`。                                                 |
| `non_target_language` | 非 `.ts` / `.tsx` 文件（如 `.css`、`.json`、`.svg`、`.mjs`）。                                 |
| `outside_src`         | workspace 内但位于 `src/` 之外的非测试、非配置 `.ts` / `.tsx` 文件（如 `apps/api/poc/`）。     |

---

## 4. AST 复杂度统计口径（仅报告，不拦截）

复用仓库现有 TypeScript Compiler API（`typescript`）解析生产 `.ts` / `.tsx` 文件；输出中固定标记 `complexity.mode: "report_only"` 与 `complexity.hardBlocking: false`。

| 指标            | 口径说明                                                                                                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **函数**        | 包含函数体（`body`）的 `FunctionDeclaration`、`FunctionExpression`、`ArrowFunction`、`MethodDeclaration`、`Get/SetAccessor`、`Constructor`。行数为 `endLine - startLine + 1`（1-indexed 物理行）。                      |
| **React 组件**  | 名称以大写字母开头（`/^[A-Z]/`）且函数自身作用域内含 JSX（`JsxElement` / `JsxSelfClosingElement` / `JsxFragment`），支持 `memo` / `forwardRef` 包裹命名解析。                                                           |
| **自定义 Hook** | 非组件且名称匹配 `/^use[A-Z0-9]/`。                                                                                                                                                                                     |
| **参数个数**    | `node.parameters.length`，排除显式 TypeScript `this` 参数。                                                                                                                                                             |
| **嵌套深度**    | 函数自身作用域内 `IfStatement`、`ForStatement`、`ForInStatement`、`ForOfStatement`、`WhileStatement`、`DoStatement`、`SwitchStatement`、`TryStatement` 的最大嵌套层数；`else if` 不额外加层，内部嵌套函数独立重置计数。 |

分布桶：函数 `>100 / >150 / >200 / >300`；组件 `>150 / >250`；Hook `>100 / >150`；参数 `≥5 / ≥6 / ≥7`；嵌套 `≥4 / ≥5 / ≥6`。同时输出每项前 15 个热点（按指标降序、路径与行号升序）。

---

## 5. JSON 输出结构（`schemaVersion: "1.0.0"`）

顶层字段：

- `schemaVersion`、`tool`、`generatedAt`、`mode`（`"check" | "report"`）、`status`（`"pass" | "warn" | "over_limit" | "error"`）、`exitCode`（`0 | 1 | 2`）
- `thresholds`、`rules`、`workspaces`
- `summary`：`totalFiles`、`totalLines`、`byTier`、`byLevel`、`byWorkspace`、`exclusionsTotal`、`exclusionsByCategory`、`errorCount`
- `files[]`：`path`、`workspace`、`lines`、`tier`、`level`、`ruleId`、`suggestedAction`、`complexity`
- `exclusions[]`：`path`、`workspace`、`category`、`reason`（排除目录含 `kind: "directory"`，排除 TS/TSX 文件含参考 `lines`）
- `complexity`：`mode`、`hardBlocking`、`definitions`、各维度分布与 `hotspots`
- `errors[]`：`code`（`CLI_ERROR` / `SCAN_ERROR` / `MISSING_WORKSPACE` / `MISSING_SRC` / `READ_ERROR` / `PARSE_ERROR`）、`path`、可选 `line`/`column`/`tsCode`、`message`

所有路径均输出为相对仓库根的 POSIX 路径，并按固定顺序排序以保证跨平台稳定。
