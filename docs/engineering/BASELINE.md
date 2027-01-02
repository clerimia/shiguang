# 逐项基线与人工例外

在仓库根目录运行，使用已安装的 pnpm 依赖和本地 Git 历史。检查只读当前工作树，结果写到标准输出。规则以[通用工程规范 §4、§5.2](STANDARDS.md#4-生产代码规模预算)为准。[完整检查和 CI 的 architecture 作业](CHECKS.md)调用该比较器，按退出码和结构化结果共同判定。

## 选择可信版本

`--base` 必填。由维护者或受保护的集成环境提供最近一次已复核、已收缩的目标版本完整提交 SHA，保留从采集版本到该提交的历史。初次建立时，维护者对照[工单逐项清单](https://github.com/clerimia/shiguang/issues/72#issuecomment-8221834870)和双报告复核首个含登记的提交，再将其指定为可信版本。`source` 是所有条目共有的原始采集提交，通常还没有登记文件，不能用来代替 `--base`。

```powershell
pnpm check:baseline -- --base <可信提交完整SHA>
```

有已登记的人工例外时，还需从同一可信上下文传入当前执行阶段。下面以 P3-04 为例，输出 JSON。

```powershell
pnpm exec node scripts/check-baseline.mjs --base <可信提交完整SHA> --phase P3-04 --format json
```

工具读取指定提交中的 [registry.json](../../scripts/baseline/registry.json)，再独立检查工作树中的登记和源码。缺提交、缺文件或解析失败即停止。工具能验证 Git 对象和采集祖先关系，无法判断谁批准了该提交、是否选中了最新版本或当前阶段是否真实。不要从候选分支读取信任参数，也不要固定使用首版、旧合并点或自动回退到 HEAD。目标版本前进后重新比较。自动化应使用受保护版本的脚本和依赖，从候选根目录执行，防止候选自行修改比较逻辑。

## 读取差异与收缩登记

检查直接调用[规模](SIZE-CHECK.md)和[依赖](DEPENDENCY-CHECK.md)的全量 report 接口。复采原始证据可运行 `pnpm --silent check:size -- --mode report --format json` 与 `pnpm --silent report:deps -- --format json`。范围、排除和解析限制沿用各自说明。比较前按当前工作树复核两份报告；扫描期间请保持源码和配置稳定。规模按自身口径复扫，核对文件、物理行数、排除项、分布和汇总，生成时间只校验格式。依赖按当前源码和配置重新解析，逐条核对目标、归属、解析方式与范围，再核对违规、闭环和未知目标。任一结果缺项或不一致都停止比较，不计为消除。普通 TS 的生成头可能只被依赖工具排除，不能用依赖图代替规模文件清单。

- `retained` 保留。规模按生产文件相对路径匹配，基线使用 `SIZE_BLOCK_NEW_801_1000` 和 `SIZE_PRIORITY_GT_1000` 两档。档内行号浮动不影响匹配。降档须同步改为较低的 `ruleId`。
- 依赖逐条匹配 `ruleId` 与 `object` 中的 `scope`、`source`、`target`、`kind`、`syntax`。生产和测试越界按各自范围保留 P2-03 的确定性判定。相同声明重复几次就匹配几次。删除部分重复声明时，允许保留任一原样登记，每笔只匹配一次，不得借此更改理由、责任域或回收阶段。行列、顺序、修改建议仅供定位。
- `CYCLE_RUNTIME` 使用分量内所有生产运行时及混合边 `object.edges`，成员由实际端点确定。允许只删边或分裂为更小分量，须按现存分量更新边表并保留治理信息。新增边、替换成员或合并分量均重新判定。代表路径变化不改变身份。
- `removed` 与 `retiredExceptions` 分别从 `entries`、`exceptions` 删除。降到提醒档也删除。`added`、`worsened` 列出未获有效例外覆盖的新违规和跨档恶化。重命名、移动、改边均按新对象处理。`errors` 标出登记差异及异常。仅允许提交本次实际收缩，禁止自动回填。比较命令不写文件。
- `warnings`、`complexity`、`typeCycles` 与 `limitations` 分别供复核规模提醒、AST 分布、类型环及动态未知目标。上游仅因动态未知给出 `incomplete` 时保留复核提示，缺报告字段或扫描出错仍失败。

Node 退出码 `0` 表示通过，`1` 表示违规或登记未按要求收缩，`2` 表示无法可靠比较。pnpm 可能统一非零退出码，自动化应同时核对 JSON 的 `exitCode`，缺失或损坏的输出一律失败。

## 例外批准和回收

两份数组中的每项均含 `ruleId`、具体 `object`、`domain`、`reason`、`retire`。存量的 `retire` 是治理排期。`exceptions` 还须有责任人 `owner` 和 `approval`，后者为本仓库 Issue 或 PR 的具体批准评论链接。审批正文留在 Issues。`retire` 和 `--phase` 只接受[定稿执行清单](https://github.com/clerimia/shiguang/issues/56#issuecomment-8180397547)中的 `Pn-xx` 编号，不存在的编号按输入异常处理。离线校验只保存每阶段的末项编号，清单调整时须同步复核[编号范围](../../scripts/baseline/registry.mjs)。工具按编号比较期限，例外在回收阶段内有效，之后拒绝；维护者仍需确认传入的执行阶段真实有效。跨档特批只覆盖指定高档，原存量不得提档。恢复原档后移除特批。

申请或续期时，维护者先在工单逐条核实批准人身份、原文、精确对象、责任人、原因和期限，续期必须有新的批准记录。由维护者独立审查并明确指定含批准数据的可信提交，再用它核验对应变更。普通比较不能批准首次登记、增补或续期，单改候选链接不能放行。工具离线检查字段、链接格式、范围、期限及与可信记录的一致性，不访问 GitHub 或推断批准意图。清除后必须移除记录，不能预留空额度。

## 自测与撤回

`pnpm test:baseline` 使用独立临时 Git 工程验证连续版本和异常退出。另跑 `pnpm test:size`、`pnpm test:deps` 核对上游。撤回时独立移除两个基线脚本入口、`scripts/check-baseline*.mjs`、`scripts/baseline/` 以及对应说明。保留 Git 和工单中的收缩证据与两个上游工具，恢复检查时从最新已收缩版本复核。
