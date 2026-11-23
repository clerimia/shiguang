# ADR 0003：Workflows 可选，模型适配层必选

- 状态：已接受
- 日期：2026-11-23

## 背景

HLD 使用 Cloudflare Workflows 编排重任务与 Dreaming。但 Workflows 依赖 Workers Paid 计划；MVP 还需要在本地、CI 与 Free 计划下可运行。同时，模型供应商可能变化（Anthropic、DeepSeek、Kimi、GLM 等），且开发与测试不应依赖外部 API。

## 决策

- **Workflows 可选**：
  - 配置了 `TASK_WORKFLOW` / `DREAMING_WORKFLOW` 且 `USE_WORKFLOWS !== "false"` 时，创建 Workflow 实例；
  - 否则在 DO 内 enqueue + kick，内联执行同一套 `runSessionNow` / Dreaming 逻辑；
  - `wrangler.jsonc` 保留 Workflows 绑定并注明 Paid 计划要求。
- **统一的 `LlmAdapter`**：
  - Anthropic Messages（原生 tool use）；
  - OpenAI 兼容 Chat Completions（`LLM_BASE_URL` + `LLM_API_KEY`）；
  - 确定性 Mock（无密钥、测试、离线演示）。
- 模型选择通过 `LLM_PROVIDER`、`LLM_MODEL`、`LLM_BASE_URL` 与 `AGENT_MODEL` 组合决定；任何缺失都安全回退到 Mock。
- Agent 的工具循环、审批恢复与结果投递都放在 `runAgent`，Workflow 只负责调度与持久化步骤，避免两套状态机。

## 结果

**收益**

- 本地与 CI 不需要 Cloudflare 账号或模型密钥。
- 用户可以先在 Free 计划体验，再按需升级启用 Workflows。
- 切换模型供应商不需要改业务代码；Mock 让端到端测试稳定、可重复。
- 长任务在 Paid 计划下获得 Workflow 的持久重试与步骤可见性。

**代价**

- 两条执行路径（Workflow / 内联）必须保持一致；目前通过共用 `runSessionNow` 控制分叉。
- 内联模式受 DO 生命周期与单实例限制，不适合高并发长任务。
- Mock 的行为是确定性的，不能代表真实模型质量；提示词与工具调用需要在真实模型上单独验收。
- 多供应商的工具调用格式差异由适配层吸收，新增供应商需要补充契约测试。

## 备选方案

- **强制 Workflows**：架构统一，但本地/CI/Free 计划不可用。
- **只用内联**：简单，但放弃 Workflow 的持久编排与步骤重试。
- **直接绑定某一家 SDK**：减少适配代码，但引入供应商锁定与额外依赖；当前使用原生 `fetch` 保持轻量。
