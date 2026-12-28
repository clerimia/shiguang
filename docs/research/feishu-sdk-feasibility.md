# 飞书 Channel SDK 可行性与 Cloudflare Workers 适配调研

- **日期**：2026-12-28
- **关联工单**：`#36`（Channel Interface 与飞书 SDK 可行性验证）
- **评估目标环境**：Cloudflare Workers + `UserHub` Durable Object（`wrangler.jsonc`: `compatibility_date = "2026-11-01"`，`compatibility_flags = ["nodejs_compat"]`）
- **结论**：**不引入 `@larksuiteoapi/node-sdk`，保留并加固精简原生 Web Crypto + `fetch` Webhook 适配器（`apps/api/src/channels/feishu.ts`）**，收口至统一 `ChannelAdapter` 契约（`apps/api/src/channels/`）。

---

## 1. 评估维度与基线约束

按 RFC-0000 与 RFC-0004，拾光采用 **1 Channel ↔ 1 独立根 Session** 与单实例 `UserHub DO` 休眠（Hibernation）模型，对飞书通道有四项硬约束：

1. **禁止依赖常驻出站 WebSocket**：不能使用长连接接收事件（Workers 无状态请求与 DO 休眠期间不维持第三方出站 WS），必须走 HTTP Webhook 入站 + OpenAPI REST 出站。
2. **单一事实源**：不新增第二套会话表、内存去重队列或独立审批状态；根会话映射、入站去重与出站审计、审批挂起分别复用既有 `channel_roots`、`channel_events`、`approvals`。
3. **安全闭环**：配置 `Encrypt Key` 时必须在网关保留精确 `rawBody` 供 `SHA-256` 签名校验（常量时间比较），并支持 `{ encrypt }`（AES-256-CBC）解密 Challenge 与 `im.message.receive_v1` 事件。
4. **边缘体积与冷启动友好**：`apps/api` 基线上传体积为 **6,260.15 KiB raw / 1,262.23 KiB gzip**（`wrangler deploy --dry-run`），需严格控制包体与模块加载开销。

---

## 2. 候选方案与同组行为样本实测

在同一组合成测试套件（明文 `url_verification`、加密 `url_verification`、`x-lark-signature` 验签及篡改拒收、加密 `im.message.receive_v1` 私聊入站、Mock OpenAPI 出站回复、50 次热请求循环）下，使用 `wrangler deploy --dry-run` 与 `wrangler.unstable_dev`（真实 `workerd`）实测两个候选：

### 2.1 候选 A：`@larksuiteoapi/node-sdk@1.78.0`（官方 Node/TS SDK）

包体与依赖结构（`es/index.js` 单体 Rollup 产物 `6,234,213` bytes）：直接依赖 `axios`、`ws`、`protobufjs/minimal`、`qs`、`lodash.merge`、`lodash.pickby`、`lodash.identity`，并静态导入 `fs`、`path`、`crypto`、`http`、`https`、`net`、`dns`、`zlib`。

| 评估项                        | 无 Shim 原生打包                                       | 带 `define: { __dirname: '"/"' }` Shim                     |
| ----------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- |
| **Wrangler 打包体积**         | `5,553,588 B` raw / `464,331 B` gzip（约 `453.4 KiB`） | `5,553,576 B` raw / `464,327 B` gzip                       |
| **Workers 启动与冷启动**      | **启动失败**：模块顶层崩溃                             | Boot `1025.0 ms` · 冷首请求 `2133.5 ms`                    |
| **热请求均值（50 次）**       | —                                                      | `11.50 ms`（50/50 通过）                                   |
| **Challenge（明文/加密）**    | —                                                      | `200`（`generateChallenge`）                               |
| **加密 DM + 验签 + 出站回复** | —                                                      | `200`（`EventDispatcher` + `Client.im.v1.message.create`） |
| **篡改签名拒收**              | —                                                      | `403`                                                      |

**暴露的问题与结构性摩擦**：

1. **默认无法在 Workers 启动**：`es/index.js` 顶层 `const FALLBACK_UA = buildUserAgent()` 调用 `getSdkVersion()`，在 `try/catch` 外部执行 `path.resolve(__dirname, '..', 'package.json')`，在 ESM Workers 中触发 `Uncaught ReferenceError: __dirname is not defined` 导致冷启动直接崩溃；必须额外注入构建期全局 `__dirname` shim。
2. **体积膨胀明显**：仅导入 `EventDispatcher / Client / generateChallenge` 即引入 `5.30 MiB` raw / `453.4 KiB` gzip，相当于现有 `apps/api` 全量压缩体积（`1,262.23 KiB`）的 **+36.8%**，包含大量死代码（100+ 开放平台 API、`WSClient`、`protobufjs`、`ws`）。
3. **验签实现存在偏移风险**：`RequestHandle.checkIsEventValidated` 对 `JSON.stringify(data)` 而非 HTTP 原始请求体（`rawBody`）计算 SHA-256，且使用普通 `===` 字符串比较（非恒定时间）；同时 `adaptDefault`/`adaptExpress` 面向 Node `(req, res)` 流，接入 Hono 需手工构造原型链 `headers` 包装对象。
4. **高层抽象与 DO 休眠/单一状态冲突**：官方新增的 `LarkChannel`（`createLarkChannel`）默认启用 `WSClient` 长连接，在 `connect()` 时请求 `/open-apis/bot/v3/info` 并把 `botIdentity` 与 `SafetyPipeline`（`DefaultCache` 去重/队列/锁）存在内存中，在 Worker 重启或 DO 休眠后会丢失状态，并与 `UserHub` 既有的 `channel_events` 去重机制重复。

### 2.2 候选 B：精简原生 Web Crypto + `fetch` 适配器（最终选定）

基于 Web Standard API（`crypto.subtle` + `connectorFetch`）实现签名校验、AES-256-CBC 解密、Challenge 应答、p2p 文本解析与 OpenAPI `tenant_access_token` / `im/v1/messages` 出站。

| 评估项                        | 实测结果（`workerd` / `wrangler`）                        | 对比官方 SDK（带 Shim）                        |
| ----------------------------- | --------------------------------------------------------- | ---------------------------------------------- |
| **Wrangler 打包体积**         | `4,738 B` raw / `1,730 B` gzip（约 `1.69 KiB`）           | **gzip 缩小 268 倍**（`-462.6 KiB`）           |
| **Workers 启动与冷启动**      | Boot `384.0 ms` · 冷首请求 `693.0 ms`                     | **启动快 2.67 倍 · 首请求快 3.08 倍**          |
| **热请求均值（50 次）**       | `9.66 ms`（50/50 通过）                                   | 快约 `16%`                                     |
| **Challenge（明文/加密）**    | `200`                                                     | 等价                                           |
| **加密 DM + 验签 + 出站回复** | `200`（Mock OpenAPI 发送 `sentDelta = 1`）                | 等价，且直接复用 `connectorFetch`              |
| **篡改签名 / 缺签名拒收**     | `403`（基于 `rawBody` + 恒定时间比对）                    | 更严格（修复缺失签名与 `JSON.stringify` 偏差） |
| **DO 休眠兼容性**             | 完全无常驻连接；状态全落 `channel_roots`/`channel_events` | 无内存去重状态丢失风险                         |

---

## 3. 落地架构与统一 Channel 抽象

在不引入第二套会话、去重队列或审批表的前提下，在 `apps/api/src/channels/` 确立统一边界：

- **`ChannelAdapter` 契约**（`apps/api/src/channels/types.ts`）：统一声明 `root` 根会话元信息、`parseWebhook(req, secrets)` 入站归一化、`deliverOutbound(message, deps)` 出站投递与 `formatUserMessageBroadcast` 实时广播帧映射。
- **通道注册表**（`apps/api/src/channels/registry.ts`）：维护 `web`（`webChannelAdapter`）与 `feishu`（`feishuChannelAdapter`），使 `UserHub`（`apps/api/src/durable/user-hub.ts`）通过统一钩子完成根会话创建、入站事件认领与出站派发，避免通道分支散落。
- **HTTP Webhook 验签链路修复**（`apps/api/src/http/routes/channels.ts`）：先读取 `c.req.text()` 原始请求体并透传 `x-lark-request-timestamp`、`x-lark-request-nonce`、`x-lark-signature` 至 `UserHub.handleFeishuWebhook`；当配置 `encrypt_key` 时对缺签名/错签名和解密失败一律 fail-closed 返回 `403`。
- **出站状态闭环**：飞书回复成功后写入 `channel_events`（`outbound`, `status='sent'`）并同步调用 `markOutboxSent`，保持 `outbox.dispatch_status` 一致性。

---

## 4. 限制与验收边界

1. **云端实网与真实凭据边界**：本轮全部集成测试与性能基准均在本地 Miniflare / `workerd` 隔离环境中使用合成密钥与 Mock Feishu OpenAPI 完成；真实飞书开放平台加密回调、事件重放与线上公网 HTTPS 连通性验收需在授权隔离环境配置真实凭据后单独执行，本文档及模拟通过不代表线上验收已完成。
2. **当前消息类型边界**：P0 飞书适配器仅承接单人私聊（`chat_type === "p2p"`）文本消息（`message_type === "text"`），群聊与 Bot 自身消息直接忽略（`200 { ok: true, ignored: true }`）；未来扩展图片、富文本或飞书交互卡片审批按钮时，只需在 `feishuChannelAdapter.parseWebhook` 与 `deliverOutbound` 内增量扩展，无需改动 `ChannelAdapter` 接口或 `UserHub` 核心编排。
