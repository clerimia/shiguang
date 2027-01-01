# 依赖边界与循环检查

从仓库根目录运行。检查器复用 TypeScript 和 Node，结果只写标准输出，由[完整检查与 CI](CHECKS.md)通过逐项基线比较新增违规。

| 命令                                         | 用途                                                               |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `pnpm check:deps`                            | 检查全部依赖，按规则显示定位、依赖链和修改建议                     |
| `pnpm report:deps`                           | 查看同一批结果，允许存在违规                                       |
| `pnpm --silent report:deps -- --format json` | 输出一个 JSON 对象，`--silent` 去除 pnpm 脚本提示                  |
| `pnpm test:deps`                             | 在系统临时目录创建合成工程，验证解析、规则、闭环和 CLI，完成后清理 |

两个扫描命令均可追加 `-- --root <目录> --format text`。默认根目录相对脚本定位。自定义根也必须有四个 workspace 的 `package.json`、`tsconfig.json` 及非空生产源码范围。

## 退出与比较

以下是 Node 工具的退出码。pnpm 9.15 的 `--silent` 可能把非零进程状态统一为 `1`。自动化如需同时保留纯 JSON 和原始退出码，请用 `pnpm exec node scripts/check-deps.mjs --mode report --format json`，检查模式改用 `--mode check`。解析失败、缺少 JSON 或 `status` 为 `error` 时应停止比较。

- `0` 表示检查没有确定违规，或报告模式完成。类型环和无法确定的动态目标供复核，单独出现时不拦截。
- `1` 表示检查模式发现生产越界、测试越界或运行时环。各项独立计入，同一声明可能触发多条规则。
- `2` 表示检查或报告未能可靠完成。参数、根目录、必需范围、配置、遍历、读取、UTF-8 解码、TS 语法或本地目标解析出错时优先返回此值。遇到源码树内的符号链接停止，避免漏扫或重复遍历。

JSON 的 `schemaVersion` 为 `1`。先检查 `mode`、`exitCode` 和 `status`。`error` 时读取 `errors[].message`，其余字段可能不完整，禁止拿来比较。其余状态按 `violations`、`incomplete`（有未知动态目标）、`clean` 的优先级给出。即使状态为 `violations` 也要检查 `limitations`。

| 字段                                             | 含义                                                                                                                                                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaces[]`、`generated[]`                    | 每个目录的 `dir`、`production`、`test` 文件数，以及排除的生成文件路径                                                                                                                                            |
| `edges[]`                                        | 全部可定位的依赖声明，含合法边。`scope` 按来源分 `production` 和 `test`，`syntax` 标记声明形式，`specifier` 保留模块名，`resolution` 记录 `path`、`alias`、`public`、`private`、`builtin`、`external` 或 `asset` |
| `violations[]`、`testViolations[]`               | 生产和测试各自命中的边界规则                                                                                                                                                                                     |
| `runtimeCycles[]`、`typeCycles[]`、`allGroups[]` | 运行时闭环、需纯类型边的闭环和完整图的全部有环强连通分量（SCC）成员列表                                                                                                                                          |
| `limitations[]`                                  | `DYNAMIC_UNKNOWN` 的所在位置，未知 `target` 为 `null`                                                                                                                                                            |

每项发现提供 `ruleId`、`scope`、`source`、`target`、`line`、`column`、`kind`、`chain[]` 和 `suggestion`。行列从 1 开始，指向声明或表达式开头。环的顶层定位取首边，沿 `chain` 逐跳检查每条边的位置，末边目标回到首边来源。`members` 列出整个分量，顺序不代表调用顺序。

相同输入按仓库相对路径（`/` 分隔）和源码位置稳定遍历，不写时间戳。比较时按规则、范围、来源、目标、边类型和声明形式逐条匹配，保留重复项。环先比较成员和分量内实际边，避免只看数量或把代表路径变化当作全部变化。行列用于回查，中文建议不作为标识。

## 范围与判定方法

- 扫描 `apps/{web,api,machine}/src`、`packages/shared/src` 下的 `.ts` 和 `.tsx`，含手写声明。复用[规模工具的分类与生成头识别](SIZE-CHECK.md)。工作区内 `test/`、`tests/`、`__tests__/`、`e2e/`、`*.test.*`、`*.spec.*` 及根 `e2e/` 的 TS/TSX 算测试。生产指向测试触发 `PRODUCTION_TO_TEST`。测试可直接验证本包旧实现，跨包边界仍适用。
- 跳过依赖、构建、缓存目录，以及范围外的配置、脚本、Go 和其他语言。`generated/` 目录、已知生成声明（如 `worker-configuration.d.ts`）和头注释标记的生成文件优先于测试分类，不作图节点，仍检查指向它们的跨包边。内置模块、外部包、样式和 JSON 等资源只保留引用，不递归分析。外部 React 包名参与纯规则检查。
- 解析静态与副作用导入、带模块名的具名和星号重导出、`import = require()`、类型表达式和动态 `import()`。动态目标支持字符串、无变量模板和可递归折叠的字符串拼接或模板插值。解析时忽略括号、类型断言、`satisfies` 和非空断言。变量、函数返回值等不做数据流推断。普通 `require()`、运行时拼装的加载器及隐式全局调用不在覆盖范围。
- 相对路径与 `paths` 别名（含 Web `@/*`）按 workspace 配置解析。别名和仓库包名或子路径重名时，优先采用实际命中的本地映射；未命中再查包出口。跨包直指源码的别名仍触发 `PACKAGE_PRIVATE`。目标路径大小写与扫描记录不一致时报错。
- 仓库包按 `exports` 的精确键或最具体的通配键匹配子路径。按声明顺序选择适用的 `import`、`require`、`default` 和自定义条件。`import = require()` 使用 `require`。类型导入、类型重导出和 `import()` 类型表达式可通过 `resolution-mode` 显式选择 `import` 或 `require`，报告在对应边的 `resolutionMode` 中记录选择。NodeNext（含由 `module` 推断的解析模式）额外匹配 `node`，Bundler 默认不匹配 `node`。NodeNext 下，TS/TSX 静态引用按最近的 `package.json` 判断模块格式，CommonJS 选 `require`，ES 模块选 `import`。用于判断模块格式的嵌套 `package.json` 读取或解析失败时报错。动态 `import()` 在两者中均选 `import`。仅纯类型边匹配 `types`，运行时和混合边定位实现文件。
- 选中的包出口必须解析到文件。显式 `.ts` / `.tsx` 路径精确匹配，`.js` 等路径保留 TypeScript 的扩展名映射。不得用同名目录的 `index` 或其他条件分支替代缺失文件。公开出口损坏或本包自引用无法解析时返回 `error / 2`。跨包相对路径及未公开包路径触发 `PACKAGE_PRIVATE`。未公开路径无法定位文件时保留包名与子路径。应用间互引触发 `APP_TO_APP`，Shared 反向引用应用触发 `SHARED_TO_APP`。
- 手写声明文件的出边、整句 `import type` / `export type` 与类型表达式均记为 `type`。类型与值并存记为 `mixed`。全部绑定为行内 `type` 时，开启 `verbatimModuleSyntax` 会留下 `import {}` 或 `export {}` 的模块加载，记为 `mixed`，关闭时记为 `type`。其余记为 `runtime`。不推断打包器消除的代码。
- 生产运行时图含 `runtime` 与 `mixed`，完整图再加入 `type`。分别计算 SCC，每个有环分量给一条实际闭合路径，含自环。完整图寻找缺少同向运行时边的纯类型边作首边，保留与运行时环重叠的类型环。测试不参与生产判环。
- [规则配置](../../scripts/deps/rules.mjs) 按 `features/<域>/`、`domains/<域>/` 识别领域。跨域只认领域根 `index.ts(x)` 和本工作区显式登记的公开操作，穿透内部文件触发 `DOMAIN_PRIVATE`。Web 的 `features/chat/handoff.ts` 许可仅限 Web。旧 API 目录按 `legacyDomains` 标明同域文件。私有仓储调用方无法证明同域或合法装配时也会列出，需核对归属。新增公开操作时同步更新规则与相邻反例，勿按整个目录放行。

## 专项规范逐项对照

下表中自动判定只针对依赖方向和声明形式。导入纯函数不能证明执行了 SQL。事务、真实调用、导出符号的业务含义及注入范围仍需读代码。

### [Web 与 Shared §8](WEB-AND-SHARED.md#8-合法与非法依赖样例供-p2-03-检查规则使用)

| 编号 | 自动判定与人工复核                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | 允许页面调用 `lib/handoff.ts` 或登记的 Chat 公开操作。人工核对草稿权属。                                                             |
| 2    | 允许页面依赖 `lib/stream-helpers.ts`，纯规则对 React 的反向依赖见 9。                                                                |
| 3    | 允许帧路由依赖 `query-keys.ts`，失效范围由测试复核。                                                                                 |
| 4    | 仅 `components/Layout.tsx` 可从通用组件层组装 `pages/ChatPage.tsx` 和 `pages/MomentStreamPage.tsx`，相邻组件仍触发 `WEB_TO_PAGE`。   |
| 5    | 允许经 Shared 的现有公开入口导入值与类型。                                                                                           |
| 6    | 通用 `lib` 反向依赖页面触发 `WEB_TO_PAGE`。                                                                                          |
| 7    | 通用 UI 与原语引用页面触发 `WEB_TO_PAGE`，绑定业务 `lib`、领域模块或 React Router 触发 `WEB_UI_BUSINESS`，通用 `lib/utils.ts` 可用。 |
| 8    | 引用草稿模块依赖页面触发 `WEB_TO_PAGE`，闭环另报。                                                                                   |
| 9    | `stream-helpers.ts` 和领域 `model/` 引入 React 或路由包触发 `WEB_RULE_REACT`。                                                       |
| 10   | 穿透 Shared 源码触发 `PACKAGE_PRIVATE`，类型边同样检查。                                                                             |
| 11   | Machine 生产运行时引用 Shared 触发 `MACHINE_SHARED_RUNTIME`，混合导入亦计入。                                                        |
| 12   | 测试直引 Shared 源码在 `testViolations` 报 `PACKAGE_PRIVATE`。                                                                       |
| 13   | 直接、间接运行时环报 `CYCLE_RUNTIME`，依赖纯类型边的环报 `CYCLE_TYPE`。                                                              |
| 14   | 允许设备会话调用 `lib/api.ts`，人工复核独立媒体连接的创建和销毁。                                                                    |
| 15   | 人工复核页面和组件的 `new WebSocket` 调用与实际 URL，全局构造器没有模块导入边。                                                      |

### [后端 §10](BACKEND.md#10-供-p2-03-判定的合法与非法依赖样例)

| 编号 | 自动判定与人工复核                                                                                              |
| ---- | --------------------------------------------------------------------------------------------------------------- |
| D-01 | 允许 HTTP → `durable/user-hub.ts`，人工确认调用 `getHub` 转发。                                                 |
| D-02 | 仅 `durable/user-hub.ts` 具备跨域仓储和服务装配许可。允许组装 Agent、Channel，人工核对最小注入。                |
| D-03 | 允许 Shared 公开入口，私有路径和反向依赖分别检查。                                                              |
| D-04 | 允许服务对 `durable/sqlite.ts` 的类型约束，保留在完整图中。                                                     |
| D-05 | Controller 直引仓储中的纯保护规则触发 `API_PRIVATE_REPO`。                                                      |
| D-06 | HTTP 引用 Agent 内部策略触发 `API_HTTP_AGENT`。                                                                 |
| D-07 | 仓储引用 `services/profile.ts` 触发 `API_REPO_UPWARD`。                                                         |
| D-08 | 仓储引用 `services/link-preview.ts` 同样触发 `API_REPO_UPWARD`。                                                |
| D-09 | 仓储引用分享协调模块触发 `API_REPO_UPWARD`，人工核对撤销时序及事务。                                            |
| D-10 | 恢复服务反向装配 DO 模块触发 `API_SERVICE_DURABLE`，引用 `repos/moment-index.ts` 另按 `API_PRIVATE_REPO` 判断。 |
| D-11 | Task 与 Trigger 同域依赖仍检查 `CYCLE_RUNTIME`。                                                                |
| D-12 | 基础工具间接环检查 `CYCLE_RUNTIME`，不按目录豁免。                                                              |
| D-13 | 工具扩展混合引用私有仓储触发 `API_PRIVATE_REPO`，保留运行时边。                                                 |
| D-14 | 服务运行时引用 Agent 触发 `API_SERVICE_AGENT`，是否形成文件环独立判断。                                         |
| D-15 | 扩展引用记忆仓储的类型和纯函数分别报 `API_PRIVATE_REPO`。                                                       |
| D-16 | 允许使用 `lib/approval-policy.ts`，人工确认纯策略职责。                                                         |

## 撤回

仅移除三个依赖脚本入口、`scripts/check-deps.mjs`、`scripts/check-deps.test.mjs`、`scripts/deps/` 和本文及 README 对应条目。规模检查不引用依赖工具，仍可单独运行 `pnpm test:size` 和原有检查。
