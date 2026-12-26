# RFC-0003：多设备 Machine 协议、Home/Companion 分层与浏览器/桌面接管

| 字段           | 值                                                                                                                                                                 |
| :------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **RFC 编号**   | `RFC-0003`                                                                                                                                                         |
| **状态**       | Accepted                                                                                                                                                           |
| **覆盖范围**   | `apps/machine`、`apps/api/src/durable/machine-runtime.ts`、`apps/api/src/http/routes/machine.ts`、`packages/shared/src/machine.ts`、`apps/web/src/pages/settings/` |
| **所属总架构** | [RFC-0000 总体架构](../ARCHITECTURE.md)                                                                                                                            |
| **关联 RFC**   | [RFC-0001 存储域与产物](STORAGE.md) · [RFC-0002 工具面与安全门禁](TOOLS.md) · [RFC-0004 任务编排与调度](TASKS.md)                                                  |
| **更新日期**   | `2026-12-24`                                                                                                                                                       |

> 本文关键词 **必须（MUST）**、**禁止（MUST NOT）**、**应该（SHOULD）**、**可选（MAY）** 遵循 RFC 2119 语义。下列阶段是协议目标，不等于每台机器已安装全部能力；实际可用性以握手 `capabilities`、部署依赖和验收记录为准。

---

> 接入流程、Server 角色、唯一 Home 路由与权限以 [RFC-0006](MACHINE-ONBOARDING.md) 为准。下文是原始设计，非当前交付清单。

## 1. 摘要（Summary）

本 RFC 定义拾光的统一多设备执行协议 **Machine**：底层复用**单一反向 WSS 连接协议 + Cloudflare DO WebSocket Hibernation 零唤醒保活**；产品与权限层明确区分 **`primary`（Home：Bot 专属常驻电脑）** 与 **`companion`（我的电脑：个人协管设备）** 两个角色；规定管理面 API、7 个文件原语 + 1 个增强 `exec`、以及复用同一协议但彼此解耦的 `browser` / `desktop.open` 浏览器与桌面接管机制。

---

## 2. 动机（Motivation）

1. **一套记忆，多台电脑，地位不同**：用户既需要一台 24×7 稳定在线、保留工具链与代码仓库的 Bot 专属主工作台（Home），也希望按需接入自己的笔记本或台式机（Companion）处理本机文件与已登录浏览器。两类设备信任边界和使用频率截然不同，但底层连接协议无需造两套轮子。
2. **个人设备位于 NAT 后且需零成本待机**：单人自部署场景下，个人电脑普遍位于家庭或公司 NAT 后，无法要求每台设备配公网域名或额外维护隧道；同时长期保持的 WebSocket 连接不能通过周期性 JSON 心跳持续唤醒 Durable Object 产生无谓计费与 SQLite 写入。
3. **拒绝过度设计与运维翻倍**：单人场景不需要后台长进程守护协议、跨机点对点文件直传或额外再运维一套独立托管 Browser 服务；协议应克制精炼、职责单一。

---

## 3. 目标与非目标（Goals & Non-Goals）

### 目标

- **协议统一、角色分层**：1 套反向 WSS 协议同时服务 `primary`（Home，0~1 台）与 `companion`（0~N 台），允许 0 台降级为纯大脑模式。
- **零唤醒保活**：空闲期间边缘自动应答心跳，达成 0 DO 唤醒、0 GB-s 计费时长、0 SQLite 写入。
- **确定性隔离与路由**：按设备隔离凭据与连接代次（`epoch`）；全局唯一设备名；目标不可用时 fail-closed，绝不静默换机。
- **按需组合浏览器与桌面接管**：将 `browser` 与 `desktop.open` 拆为独立 capability，以 daemon / `ego-browser` 为设备级控制权锁事实源。

### 非目标（Explicit Non-Goals）

- 后台长进程托管协议（`process.*`）。
- 跨机文件直传（`transfer.put`）与大文件分片续传。
- 独立托管 Browser 服务。
- 交互式 PTY。
- 云供应商资源生命周期管理（自动购买/创建/销毁）、密钥代理或公网预览入口。
- 将文件路径检查或 `cwd` 限制伪装为 Shell 沙箱。

---

## 4. 详细设计（Specification）

### 4.1 角色分层、命名路由与三类状态分离

Machine 是本地能力与本地状态的所有者，**不是**新的用户、会话或 Task 队列。

| 维度             | `primary` · Home（Bot 专属常驻电脑）                                                                             | `companion` · 我的电脑（个人协管设备）                             |
| :--------------- | :--------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------- |
| **产品定位**     | Bot 专属常驻持久办公桌（Agent 的一等持久资源，**不是用完即毁的临时沙箱**）                                       | 借用主人的个人设备桥                                               |
| **数量与降级**   | 至多 1 台启用；允许 0 台（纯大脑模式）                                                                           | 0~N 台，可独立接入                                                 |
| **在线特征**     | 24×7 常驻（工具链、仓库、缓存、浏览器 Profile 长期保留）                                                         | 按需在线，合盖即离线                                               |
| **默认信任档位** | `autonomous`（OS 账号兜底，不弹逐条审批）                                                                        | `confirm_high_risk`（高危操作走 `ToolPark` 审批）                  |
| **模型工具面**   | 仅后台 Task Worker 在 Home 在线时直出 7 文件原语 + 增强 `exec`（见 [RFC-0002](TOOLS.md) / [RFC-0004](TASKS.md)） | 仅后台 Task Worker 经延迟工具 `device_list` / `device_invoke` 调用 |

- **命名与路由**：设备名**必须**不区分大小写全局唯一（重名返回 `409`）；内部路由一律使用永久 `node_id`。工具回执**必须**标明目标设备名与 `node_id`。指定设备离线或未声明所需能力时**必须** fail-closed，**禁止**静默切换到其他在线设备。
- **三类状态严格分离**：
  - **Cloudflare 边缘侧**：`Memory`、`Task`、`Vault`、R2 `agent/` 暂存与显式发布的 `Artifacts`（见 [RFC-0001](STORAGE.md)）。
  - **各设备磁盘侧**：Home 持久工作台、各机草稿工作区与本地浏览器 Profile（Profile **禁止**跨机复制）。
  - **进程内存侧**：当前 socket、运行句柄与临时输出（daemon 重启不声称恢复进程内状态）。

### 4.2 管理面 API 契约（P0）

沿用 Worker 登录会话，统一前缀 `/api/settings/capabilities/machines`，所有响应**必须**携带 `Cache-Control: private, no-store`。设置概览保留 `machine`（当前 Home / 默认设备或 `null`）并新增 `machines` 数组。在线状态以当前活跃 WebSocket 为准，**禁止**轻信数据库残留的 `online` 标记。

| 方法与路径               | 输入 → 输出                                                                                                                                                                                                                                                                           |
| :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /`                  | `{ items: MachineNode[] }`（含 `role`、`trust_mode`、`is_default`、`capabilities`、实时连接态）                                                                                                                                                                                       |
| `POST /`                 | `{ name, role?, trust_mode? }` → `{ node, pairing_code, expires_at, ws_path, install_sh_path, install_ps1_path, bundle_sha256 }`（配对码 10 分钟内一次性有效；安装脚本与单文件 bundle 经只读公共路由 `/api/machine/bundle.mjs`、`/install.sh`、`/install.ps1` 下发并附 SHA-256 校验） |
| `POST /:id/pairing`      | 重发配对码（同步返回 `install_sh_path`、`install_ps1_path`、`bundle_sha256`），旧码立即失效；兑换时替换设备凭据                                                                                                                                                                       |
| `PATCH /:id`             | `{ name?, role?, trust_mode?, enabled?, is_default?: true }` → `MachineNode`                                                                                                                                                                                                          |
| `POST /:id/rotate-token` | 仅回显一次 `{ node, plain_token, ws_path }`                                                                                                                                                                                                                                           |
| `DELETE /:id`            | 撤销绑定、断开连接，保留历史交付记录；不删除远端磁盘文件                                                                                                                                                                                                                              |
| `POST /api/machine/pair` | 仅持一次性凭据 `{ pairing_code }` → `{ node_id, token, ws_path }`；明文令牌**禁止**写库或写日志                                                                                                                                                                                       |

**管理面不变量**：

- 同一实例同一时刻至多存在 1 台启用的 `role = primary`；将新设备设为 `primary` 时**必须**在事务内原子降级原 `primary` 为 `companion`。
- 首次部署环境变量凭据仅引导一次；删除最后一台设备后**禁止**自动复活。
- 轮换令牌、停用或删除设备时，**必须**立即断开该设备既有控制连接与桌面视图通道。

### 4.3 反向 WSS 连接与零唤醒保活（P0）

- **反向拨出与认证**：daemon 主动连接 `/api/machine/ws`（对外一律 HTTPS/WSS，明文仅限本地回环开发），携带 `Authorization: Bearer <token>`。服务端仅通过令牌哈希映射确定 `nodeId`，**禁止**信任 URL 参数、`hello` 声明或客户端附加的内部请求头。
- **Hibernation 状态锚定**：DO WebSocket attachment 保存 `{ kind, nodeId, epoch, capabilities }`。恢复休眠连接时按设备标签检索 socket，**禁止**以进程内 `Map` 作为唯一在线目录；同设备新连接仅替换同设备旧连接，互不影响其他设备。
- **零唤醒边缘保活**：启用 DO WebSocket Hibernation API，在 `UserHub` 构造阶段注册边缘自动应答：

```ts
this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
```

- daemon 定期发送纯文本 `ping`，Cloudflare 边缘直接回复 `pong`：**空闲期间 0 DO 唤醒、0 GB-s 计费时长、0 SQLite 写入**。
- daemon 连续超时未收到 `pong` 时判定半开断线并指数退避重连。
- 仅 `hello` 握手、连接建立/断开与实际 RPC 调用唤醒 DO。

- **帧协议与代次隔离**：帧类型收敛为 `hello`、`rpc_request`、`rpc_response`。`hello` 仅声明本机真实可用的 `capabilities`（未安装或未配置的能力**禁止**声明）。RPC 响应**必须**同时匹配 `nodeId`、`epoch`、`id` 与 `method`；超时或断线仅结束当前连接待处理请求，迟到响应一律丢弃，连接重建后**禁止**自动重试变更类请求。

单次 RPC 示例：

```json
{
  "type": "rpc_request",
  "id": "rpc_a",
  "method": "exec",
  "params": { "command": "npm run build", "cwd": "app" }
}
```

### 4.4 Daemon 标准能力原语（P1）

模型侧暴露映射（Home 直出 vs. Companion 走 `device_list` / `device_invoke`）遵循 [RFC-0002](TOOLS.md) §4.2–4.3。Daemon 侧实现以下标准原语：

1. **7 个文件原语**：
   - `ls`：列出工作区目录项。
   - `read`：读取工作区文件，支持按行分页（`offset` / `limit`）、页内搜索（`query` + `contextLines`）、JSON 切片（`jsonPointer`）与图片多模态返回。
   - `write`：创建或原子覆盖写入文件。
   - `edit`：精确字符串替换（避免整文件覆写）。
   - `delete`：删除工作区内文件或目录。
   - `glob`：按 glob 模式匹配路径。
   - `grep`：检索文件内容。
2. **1 个增强执行原语**：
   - `exec`：一次性 Shell 命令执行；支持工作区相对 `cwd` 与敏感环境变量过滤；默认超时 2 分钟、上限 5 分钟，超时**必须**中止整个进程树；单次输出 > 30KB 时自动落盘至工作区 `.shiguang-tmp/<id>.log`，仅返回预览、总字节数与相对路径引用。
3. **2 个内部 RPC（禁止暴露给模型）**：
   - `stat`（健康/元信息探测）、`read_artifact_bytes`（供边缘大脑在 `publish_artifact` 时拉取字节快照）。

### 4.5 浏览器与桌面接管（P2）

复用 Machine 协议承载浏览器与桌面接管，并将结构化控制与实时画面解耦为两个独立 capability（统一经 `device_invoke` 调用）：

- **`browser`**：基于 `ego-browser` TaskSpace 的受控结构化操作（优先快照与元素引用，不把桌面像素当主要控制方式）及 `handoff` / `resume`；支持压缩友好元数据 `note` 与 `status_label`。登录由用户在设备上完成，Profile 不跨机复制。
- **`desktop.open`**：可选二进制 VNC 通道，仅桥接本机固定 `ego-console /vnc/websockify`。

**按需部署组合**：

| 场景                      | 声明的能力组合                                                                                   |
| :------------------------ | :----------------------------------------------------------------------------------------------- |
| 无头 Linux VPS            | `browser` + `desktop.open`（+ 可选文件/`exec`）                                                  |
| 个人 macOS / Windows 电脑 | 仅 `browser`（本机直接操作窗口，无需 VNC）                                                       |
| 强隔离登录态与 Shell      | 单独起一个仅声明 `browser`（+ 可选 `desktop.open`）、不声明 `exec` / `write` 的独立 Machine 节点 |

**安全通道与设备级控制权锁**：

- 用户在 Web 发起视图后，Worker 校验登录与同源，UserHub 签发短时视图会话；Machine 仅向已注册同源 Worker 回连。**禁止**对外暴露 CDP、RFB、控制台令牌或任意端口转发；原始二进制画面帧**禁止**进入普通 JSON RPC、SQLite、模型上下文或日志。
- 共享 Xvfb 场景下控制权锁按**设备**而非单个空间加锁，不同设备互不阻塞。**锁以 daemon / `ego-browser` 为事实源**，UserHub 仅同步镜像；用户持有控制权期间暂停前台自动化。
- **关闭画面不等于交还控制权**：必须由用户显式交还后才恢复自动化。
- **内嵌接管流**：Bot 发起 `handoff` 时在 Chat / Task 推送内嵌接管卡（有 `desktop.open` 展示「打开画面 / 交还控制权」，无 `desktop.open` 展示「已完成交还」）；设置页设备卡片保留手动接管入口。

### 4.6 产出物多机溯源（P3）

与 [RFC-0001](STORAGE.md) §4.5 一致，`publish_artifact` 从 Machine 拉取快照固化时，按修订版本写入 `source_machine_id` 与 `source_machine_path`；源设备离线、移除或清理工作区不影响历史 `Artifact` 查看与下载。

---

## 5. 安全与可靠性保证（Security & Reliability）

1. **信任档位与审批边界**：
   - `autonomous`（Home 默认）：由操作系统账号决定权限，不弹逐条审批。
   - `confirm_high_risk`（Companion 默认）：放行 `ls / read / glob / grep` 与常规工作区 `write / edit`；拦截 `delete`、高危 `exec`（由 `machine-risk.ts` 判定）与 `browser` 敏感操作进入 `ToolPark / ApprovalSignal` 挂起审批。
   - 定时触发任务（Routine）与一次性后台任务共享同一设备信任档位与审批边界，不单设特殊只读阉割（详见 [RFC-0004](TASKS.md)）。
2. **明确非沙箱声明**：路径校验与 `cwd` 限制仅防误操作，**不构成 Shell 沙箱**；需强隔离时应使用独立 OS 账号、容器或分离节点。
3. **凭据与连接隔离**：节点凭据按设备隔离、以哈希存库、绝不泄露大脑侧模型 API Key；设备 B 的任意伪造帧无法完成设备 A 的待处理 RPC。
4. **副作用不可重放**：`write / edit / delete / exec / browser` **禁止**标 `replay: "safe"`，断线或超时不自动重试。
5. **能力驱动跨平台**：以 `capabilities` 而非 OS 名称判断功能；Linux 为首个正式部署目标，macOS / Windows 复用 Node daemon 且不假设存在 X11。

---

## 6. 备选方案与取舍（Alternatives Considered）

### 6.1 为什么 Home VPS 是持久化一等资源而非临时沙箱

Today 是多租户 SaaS，云电脑是随时回收的临时沙箱，因此所有持久化必须压在 `storage://`。拾光是纯单人自部署，Cloudflare DO/R2 是轻大脑，用户的 VPS 是长期持有的算力与环境资源（工具链、代码仓库、缓存、浏览器 Profile 均长期保留）。确立 1 台 `primary` Home 享有 `autonomous` 权限与直出高频工具，同时支持 0 台纯大脑降级与 `companion` 设备桥，最契合单人真实 Workload。

### 6.2 为什么保留反向 WSS + 零唤醒保活，而非正向 HTTP / Caddy

云电脑实测采用签名 HTTP/1.1 → 反代 → 回环 daemon，前提是平台与容器同处内网且需要网关无状态管理海量容器。拾光面向单人自部署，个人设备普遍位于家庭或公司 NAT 后；若改用正向 HTTP，每台电脑都要额外安装维护 `cloudflared` 等隧道且受 Cloudflare 100 秒代理超时限制。保留反向 WSS 配合 `setWebSocketAutoResponse("ping", "pong")`，既能零配置穿透 NAT，也能在空闲期实现 **0 DO 唤醒、0 GB-s 计费、0 SQLite 写入**。

### 6.3 为什么砍掉 `process.*` / `transfer.put` 并复用 Machine 协议承载 Browser

- **砍掉 `process.*` 与 `transfer.put`**：增强一次性 `exec`（最长 5 分钟 + 超 30KB 落盘引用）已覆盖绝大多数单人场景；需要固化留存的成果统一走 `publish_artifact`，避免维护复杂的长进程状态机与文件分片直传协议。
- **Browser 复用 Machine 协议**：另建独立托管 Browser 会让单人自部署运维翻倍，且无法利用个人本机已登录浏览器。将 `browser` 与 `desktop.open` 拆为独立 capability 复用 Machine 协议，同时覆盖无头 VPS 远程接管、本机直连与“仅开 browser 不开 exec”的强隔离部署。

### 6.4 外部设计参考对照

原始参考（2026-12-24 查阅，均为单次环境观察，非平台协议规范）：

| 原文                                                                                                                                             | 重点章节                                                                                                                                                                                                                                              | 拾光采用                                                                                            | 不照搬                                               |
| :----------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- | :--------------------------------------------------- |
| [云电脑架构解剖 · 飞书](https://mfyy1v487k.feishu.link/app/app_17mkyf5n6hd)                                                                      | 01 一条命令的六跳、03 按路径分流、06 容易混淆的概念                                                                                                                                                                                                   | 一次性 `exec`、输出超限落盘返回引用；文件、浏览器与桌面按通道分离                                   | 不复制容器公网入口或正向 HTTP（单人设备位于 NAT 后） |
| [Today 能力架构与产物管理 · 分享原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvbzdsSll6bFc2N0JzdGIyMnpBNkVp) | [五条通路](https://artifacts.todayai.cn/s/storage/o7lJYzlW67Bstb22zA6Ei#paths)、[产物生命周期](https://artifacts.todayai.cn/s/storage/o7lJYzlW67Bstb22zA6Ei#flow)、[版本与交付](https://artifacts.todayai.cn/s/storage/o7lJYzlW67Bstb22zA6Ei#version) | 专属执行环境直出高频工具 + 个人设备走 `DeviceList / DeviceInvoke`；草稿与交付分离；按设备与版本追溯 | 不把 VPS 当临时沙箱；不复制平台工具数量、路径与配额  |
| [我的工具清单 · Today 原页](https://todayai.cn/share/aHR0cHM6Ly9hcnRpZmFjdHMudG9kYXlhaS5jbi9zL3N0b3JhZ2UvNUV6ZDhGMkZRcGtOTFJ4WDhBVXdJ)           | 04 记忆与保险箱、07 文件、09 设备与浏览器                                                                                                                                                                                                             | 常驻 + 延迟加载、复合 `memory`、增强 `read`、`note` / `status_label` 元数据                         | 不照搬电话、头像生成与 4 个时间工具                  |

---

## 7. 演进阶段与验收清单（Rollout & Acceptance Criteria）

### 演进阶段

- **P0**：设备身份与角色字段（`role`、`trust_mode`）、管理面 API、单 `primary` 原子降级、`MachineRuntime` 接入 `UserHub`、DO WebSocket Hibernation + `setWebSocketAutoResponse("ping", "pong")` 零唤醒保活。
- **P1**：Daemon 7 文件原语 + 增强 `exec`（2m/5m 超时杀进程树 + 30KB 落盘 `.shiguang-tmp/`）、与 [RFC-0002](TOOLS.md) 对齐的工具分层映射、HITL 门禁与副作用禁重放。
- **P2**：解耦 `browser` 与 `desktop.open`、daemon 事实源设备级控制权锁、Chat/Task 内嵌接管卡与显式交还流。
- **P3**：`publish_artifact` 写入 `source_machine_id` 与 `source_machine_path` 实现多机产物溯源。

### 验收清单

- [ ] **隔离与命名**：A、B 两台设备同时在线，B 伪造应答无法完成 A 的请求；A 断线/重连/轮换/停用不影响 B。仅允许 1 台启用 `primary`；Home 离线时直出工具自动隐藏；重名返回 `409`；不可用设备 fail-closed 不静默换机。
- [ ] **零唤醒与重放安全**：空闲期间 `ping` / `pong` 由边缘自动应答，DO 0 唤醒、0 写库；半开断线自动重连恢复在线态；变更类调用断线不重试，迟到响应丢弃。
- [ ] **信任档位与门禁**：`autonomous` 不弹逐条审批；`confirm_high_risk` 放行只读与常规工作区 `write / edit`，拦截 `delete`、高危 `exec` 与 `browser` 敏感操作进入审批挂起；定时任务与一次性任务遵循同一设备信任与审批边界。
- [ ] **标准原语与溢写**：Home 直出 7 文件原语 + 增强 `exec`、`read` 增强参数与图片多模态、Companion 走 `device_list / device_invoke`；`exec` 超 30KB 落盘 `.shiguang-tmp/` 返回预览与路径引用，超时中止进程树。
- [ ] **浏览器与桌面**：`browser` 与 `desktop.open` 可独立声明；无 `desktop.open` 时接管卡仅展示「已完成交还」；验证设备级锁、关闭画面不交权、显式交还恢复、视图过期与断线清理；不读取真实登录态。
- [ ] **产物溯源**：`publish_artifact` 记录 `source_machine_id` 与路径，移除源设备后历史修订仍可下载。

### 外部参考

[Simular Box](https://box.simular.ai/docs/mcp) · [Cloudflare Sandboxes](https://developers.cloudflare.com/sandbox/commands/) · [Cloudflare DO WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) · [Daytona](https://www.daytona.io/docs/en/process-code-execution.md) · [E2B](https://docs.e2b.dev/sandbox/persistence) · Today/云电脑设计参考（2026-12-24）。
