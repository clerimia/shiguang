# 路线图与待定决策

## 已完成（MVP 垂直切片）

- [x] pnpm monorepo、严格 TypeScript、共享 Zod 契约
- [x] 口令登录、HMAC Cookie、Bearer
- [x] 时光回廊：捕获、图片、搜索、线索回复、编辑/删除、多选移交
- [x] 主对话：乐观发送、Outbox 卡片、实时推送、断线补齐
- [x] Agent runner：工具循环、Tier 2 审批、静默终态、跟进定时器
- [x] 后台任务：步骤轨迹、任务内追问、中止、任务门户卡
- [x] 例程：cron 校验、启停、下次运行、到期触发
- [x] 活记忆：Markdown 树、编辑、乐观锁、版本 diff、受保护文件
- [x] Dreaming：夜间 03:00、手动触发、严格 JSON 操作、变更留痕
- [x] 透明视界：Inbox / Outbox / Timers / Traces / Dreaming diff
- [x] Mock LLM、Resend Mock、可选 Tavily、可选 Workflows
- [x] Miniflare 集成测试、共享契约测试、前端工具测试
- [x] ESLint、Prettier、GitHub Actions、部署文档

## 下一阶段建议

### 体验

- [ ] 逐 token 流式输出（当前 `chat.stream_delta` 帧已定义但未发送）
- [ ] Service Worker 与离线应用壳，补齐 PWA 安装体验
- [ ] 移动端推送/通知（Web Push 或 Bark/Telegram 等外部通道）
- [ ] 回廊搜索高亮、按标签/时间筛选、批量归档
- [ ] 任务步骤的可折叠时间线与失败重试按钮
- [ ] 记忆文件的创建、重命名与导入/导出

### Agent 能力

- [ ] 日历与提醒工具（需要你选择日历提供方）
- [ ] 更细的 Tier 0/Tier 1 工具权限与审批模板
- [ ] 为不同任务配置模型（快模型做整理，强模型做规划）
- [ ] Dreaming 的“建议但不自动写入”模式
- [ ] 长期指标：记忆命中率、静默率、审批通过率

### 工程

- [ ] React 组件交互测试（Testing Library 或 Playwright）
- [ ] 前端按路由代码分割，降低首屏包体
- [ ] Durable Object 迁移演练与备份/恢复脚本
- [ ] 结构化日志与错误上报（Sentry 或 Workers Logs）
- [ ] 速率限制与异常登录告警
- [ ] 数据导出（Markdown + JSON）与一键删除

## 需要你拍板的决策

| 决策            | 选项                                                     | 建议                                              | 影响                                                                             |
| --------------- | -------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------- |
| Cloudflare 计划 | Workers Paid / Free                                      | **Paid**，启用 Workflows 托管长任务与 Dreaming    | Free 需移除 `workflows` 绑定并设 `USE_WORKFLOWS=false`，长任务受 DO 生命周期限制 |
| 模型供应商      | Anthropic / OpenAI 兼容（DeepSeek、Kimi、GLM…）/ 仅 Mock | 先用 **Anthropic** 验证体验；成本敏感时切兼容网关 | 影响 `LLM_*` 环境变量、提示词调优与工具调用稳定性                                |
| 邮件通道        | Resend / 其他 / 保持 Mock                                | **Resend + 已验证发件域名**                       | 需要域名与 DNS 配置；未配置时审批通过只模拟发送                                  |
| 联网搜索        | Tavily / 不使用                                          | 先 **可选**，按需开启                             | 没有 key 时 Agent 只能读取已知 URL                                               |
| 开源许可        | MIT / Apache-2.0 / 保持私有                              | 若公开则 **MIT**；私人使用可不加                  | 影响仓库可见性与他人复用                                                         |
| 远程与部署      | GitHub 私有/公开、自定义域名                             | 先私有仓库 + `workers.dev`，稳定后再绑域名        | 影响 CI、备份与分享方式                                                          |
| 数据保留        | 永久 / 定期清理 / 导出后清理                             | MVP 先永久保留，后续加导出                        | 影响隐私与存储成本                                                               |

## 验收口径（当前）

- 无模型密钥时，`pnpm dev` 可完成登录、捕获、移交、对话、审批、任务、记忆编辑与 Dreaming 手动触发。
- `pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build` 全绿。
- 部署时只需配置 `APP_PASSCODE` 与 `SESSION_SECRET` 即可启动；其余能力按需开启。
- 不修改回廊原始记录；外部副作用未经批准不执行；夜间无事可静默。
