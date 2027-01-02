# 拾光（ShiGuang）可观测性、隐私脱敏与外部探测规范

本文档定义生产运维下的结构化日志契约、隐私脱敏边界、健康探测模型与**实例外主动探测要求**。拾光坚持**单人自部署、零默认第三方 SaaS 监控**原则。

---

## 1. 结构化日志契约（Structured Event Logging）

所有 Worker 与 `UserHub` Durable Object 运行时日志均通过 `apps/api/src/lib/logger.ts` 输出单行 JSON：

| 字段            | 必填 | 说明                                                                                                                                                                                                        |
| :-------------- | :--- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timestamp`     | 是   | UTC ISO 8601 时间戳                                                                                                                                                                                         |
| `level`         | 是   | `info` / `warn` / `error`                                                                                                                                                                                   |
| `correlationId` | 是   | 关联 ID：优先读取合规请求头 `X-Correlation-Id` / `X-Request-Id`（`8–64` 位安全字符），否则生成 `req_<uuid>` / `hub_<uuid>` / `run_<id>`                                                                     |
| `version`       | 是   | 受影响版本：来自 `CF_VERSION_METADATA.tag` / `CF_VERSION_METADATA.id` / `APP_VERSION` / `0.1.0`                                                                                                             |
| `event`         | 是   | 事件名称（如 `http.request`、`http.error`、`model.outage_entered`、`model.recovered`、`feishu.outbound_failed`、`r2.operation_failed`、`machine.rpc_failed`）                                               |
| `durationMs`    | 是   | 耗时（毫秒，非负整数）                                                                                                                                                                                      |
| `errorCategory` | 是   | `none` / `auth` / `validation` / `not_found` / `conflict` / `rate_limit` / `quota` / `upstream_model` / `upstream_feishu` / `storage_r2` / `storage_sqlite` / `machine` / `network` / `config` / `internal` |
| `errorCode`     | 否   | 稳定错误码（如 `UNAUTHORIZED`、`R2_UNAVAILABLE`、`MACHINE_OFFLINE`）                                                                                                                                        |

### 关联追踪与客户端安全错误

- 每次 HTTP 响应均返回 `X-Correlation-Id` 响应头；错误 JSON 同步携带 `error.correlation_id`。
- 维护者可通过 `correlationId` 在边缘日志中定位一次请求或后台运行的 `version`、`event`、`durationMs` 与 `errorCategory`。
- 客户端仅收到脱敏后的安全 `error.code` 与 `error.message`；内部 `500` 未捕获异常统一返回通用安全提示（`INTERNAL`），**绝不返回**内部堆栈、凭据、上游原始响应或 URL 查询参数。

---

## 2. 严格隐私脱敏边界（Zero-Leak Redaction）

以下内容**禁止**出现在日志、错误响应、`run_traces`、健康诊断摘要与公开 CI 产物中：

1. **私人正文与上下文**：`content`、`text`、`body`、`prompt`、`messages`、`content_md`、`summary`、`user_facing_message`、`arguments` 等。
2. **凭据与令牌**：API Key（`sk-*`、`sk-ant-*`）、捕获令牌（`sg_cap_*`）、飞书 `app_secret` / `verification_token` / `encrypt_key` / `tenant_access_token`、`Bearer` / `Basic` 头、Session Cookie、JWT、Machine Token 与临时配对码。
3. **敏感 URL 与查询参数**：`/share/<token>` 路径段统一脱敏为 `/share/[REDACTED]`；外链或回调 URL 的 userinfo 与 query/hash 统一屏蔽；`wrangler.jsonc` 关闭 Cloudflare 自动 `invocation_logs` 以防路径分享令牌落盘。
4. **原始上游响应与堆栈**：模型网关、飞书或 R2 的原始响应体与 `Error.stack` 不进入客户端响应或日志正文。
5. **浏览器/桌面接管内容**：`MachineVisualRelay` 的 JPEG 二进制画面帧与键盘/鼠标控制输入不记录内容，仅记录脱敏后的 `nodeId` 与 `viewId`。

---

## 3. 健康探测模型（Liveness vs Dependency Health）

| 端点                                         | 鉴权要求       | 探测范围                                            | 语义与返回码                                                                                                                                         |
| :------------------------------------------- | :------------- | :-------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health/live`<br>`GET /api/health/live` | 公开           | 仅 Worker 进程存活                                  | 恒返回 `200 { status: "ok", process: "ok", version, timestamp }`，不代表依赖健康                                                                     |
| `GET /health`<br>`GET /api/health`           | 公开           | 进程 + DO SQLite / R2 / Model / Scheduler 聚合状态  | 仅返回 `{ status, process, dependencies, version, timestamp }`；`degraded` 返回 `503`，`ok` / `unknown` 返回 `200`；**不暴露**依赖名称、报错或主机名 |
| `GET /api/health/details`                    | **限主人会话** | 逐项依赖延迟、分类、调度状态与最近脱敏故障/恢复事件 | 未登录返回 `401`；已登录返回各依赖 `ok` / `degraded` / `unknown` 详情（含未接线项如 `backup: { status: "unknown", wired: false }`）及最近事件        |

### 三态定义

- `ok`：进程或依赖探测成功且运行正常。
- `degraded`：已接线核心依赖探测失败或处于熔断/故障态（DO SQLite 不可达、R2 读写失败、Model 熔断/限流/余额不足/鉴权失败、Scheduler 触发积压无 Alarm）。
- `unknown`：依赖尚未配置、尚未验证或尚未接线（如新部署尚未配置模型时的 `model`，或未接线的 `backup`），与进程存活和运行时故障明确区分。

---

## 4. 实例外探测要求（Out-of-Instance Probing）

由于 `UserHub` Durable Object 的 `alarm()` 与日志输出依赖 Cloudflare Worker 区域及路由可用性，当出现边缘路由异常、DO 卡死或区域性故障时，**实例内部无法自报失联**。因此生产上线必须配置**位于 Cloudflare 实例之外**的轻量主动探测：

1. **探测目标**：从主人自备外部节点（如个人 VPS `cron`、独立机器或私有 CI 定时任务）周期性请求 `GET https://<your-domain>/api/health`（每 1–5 分钟一次，超时 ≤ 10 秒）。
2. **告警判定条件**：
   - HTTP 状态码非 `200`（如 `503` 表示依赖 `degraded`，`5xx`/`4xx`/超时表示边缘或网络故障）；
   - 或响应 JSON 中 `dependencies === "degraded"`；
   - 连续 2 次以上探测失败时触发告警（避开单次瞬时抖动）。
3. **进程存活与依赖故障分诊**：
   - 若 `/api/health/live` 为 `200` 而 `/api/health` 为 `503`：进程存活但后端依赖（DO SQLite / R2 / 模型 / 调度器）异常；主人登录后访问 `/api/health/details` 或按响应头 `X-Correlation-Id` 检索日志定位具体 `errorCategory`。
   - 若 `/api/health/live` 同样超时或返回 `5xx`：Worker 入口或 DNS/TLS 层故障，需从外部网络与 Cloudflare 控制台排查。
4. **零第三方 SaaS 依赖**：上述探测仅依赖标准 `curl`/HTTPS GET 与自备提醒渠道（如主人自有飞书机器人或本地通知脚本），**不默认绑定** Datadog、Sentry 等第三方监控服务，也不将探测流量写入主对话或拾光时间流。
