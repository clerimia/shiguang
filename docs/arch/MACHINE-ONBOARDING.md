# RFC-0006 · Machine 接入与管理

2026-12-26 · 设计决策已确认，交付状态以测试和发布记录为准。本文替换 [RFC-0003](MACHINE.md) 的角色、默认路由、首次安装与画面边界。保留单用户、Worker 网关、UserHub DO、反向 WSS 和既有审批。对应 [交互稿](../design/machine.html)。

## 一条默认路径

初见或设置 → 能力 → 设备。按用途选专属电脑或管理服务器 → 复制命令 → 在 Linux 主机运行 → 网页确认目标已上线。无需命名、选择发行版、填写公网地址。签名 Go 版无需预装语言运行时；兼容安装路径必须提前注明 Node.js 要求。SSH 安装是同一会话的可选执行端，未通过验证时不收集凭据。没有设备仍可使用全部云端功能。

| 用途               | role      | 数量 | 隐式执行   | 新设备信任        |
| ------------------ | --------- | ---- | ---------- | ----------------- |
| 专属电脑 Home      | primary   | 0–1  | 唯一工作区 | autonomous        |
| 受管服务器 Server  | server    | 0–N  | 禁止       | confirm_high_risk |
| 我的设备 Companion | companion | 0–N  | 禁止       | confirm_high_risk |

每台 VPS 独立安装。`is_default` 仅表示启用的 Home，不再提供独立开关。指定目标按永久 ID 校验 enabled、活跃连接和能力，缺失即失败；不得因 Home 不在线、没有某能力就借用 Server。一次性与定时任务走同一权限和目标选择；读写、执行、发布不能因角色变更中途换机。替换 Home 是显式确认的原子操作：原 Home 转 server 并恢复高危审批，不搬文件和 Profile，不改机器系统账号。Companion 不允许直接转换。独立账号为默认；当前非 root 账号和 root 仅在高级选项出现，root 要求明确确认。审批不是 Shell 沙箱。

## 初见与设置共用接入流程（目标设计）

[初见](FIRST-MEETING.md)和设置均提供「给助手一台专属电脑」「让助手管理我的服务器」。先显示自备 Linux 与执行权限，明确选择后才能创建安装会话。离开不取消安装；返回以会话 ID 查进度，明文安装码不持久化，不通过状态接口补发。配对和定向探测仍按下文。

**设备授权（目标设计）**：`device_list` 能发现服务器，但模型填入 `node_id` 不代表主人点名。用户从设备选择或确认界面指定服务器后，服务端将允许的 ID 固化到 Task、对应 Run 与已确认的定时规则。仅自然语言且未绑定时，展示候选设备给用户选择，不按模型猜测授权。每次设备调用（含只读、浏览器、`read_artifact_bytes`、审批恢复）先验当前运行范围、角色、在线状态与能力，再走原风险策略。默认 Home 不自动扩展到其他设备；原 Home 降级后旧授权不再适用。任务恢复、工具参数和自动重试不得扩大范围。

验收：A、B 两台在线 Server，仅选 A；模型枚举后尝试读取 B 或从 B 交付文件，无 RPC。重启、审批恢复及角色变化后复测，不能自动切换设备。

## P0 · 线上契约

新增契约先在 `packages/shared/src/contracts.ts`、`machine.ts` 定义。以下管理路径相对 `/api/settings/capabilities/machines`，要求现有会话、同源保护与 no-store。公开的安装和配对接口不得接受用户指定的下载 URL 或回连目标。

| 操作                                 | 输入                            | 返回与不变量                                                                                                                                                            |
| ------------------------------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST `/installations`                | `{role: 'primary' 或 'server'}` | `MachineInstallation`：`id, role, pairing_code, expires_at, install_sh_path, stage, node_id, error`；仅此响应有明文一次码，10 分钟。已有 Home 时新增 Server，再显式切换 |
| GET `/installations/:id`             | —                               | `MachineInstallationStatus`：同上去掉 `pairing_code, install_sh_path`。仅弹层打开期间短轮询，终态停止                                                                   |
| POST `/api/machine/progress`         | `{pairing_code,stage}`          | 只接受 `checking / downloading / verifying / failed`，仅有效且未兑换的安装码，单调推进，不接受日志或自报成功                                                            |
| POST `/api/machine/pair`             | `{pairing_code,hostname?}`      | 保留 `{node_id,token,ws_path}`。事务内单次消费，正式建节点并以 hostname 命名，自动消歧；重复配对既有 ID 不重命名。过期、竞争或撤销时失败，不替换已有 Home               |
| GET `/`、PATCH `/:id`、DELETE `/:id` | 复用现有 MachineNode            | 返回所有机器，概览 `machine` 仅 Home。停用/解绑/换密及时断开；设备探测使用指定 ID                                                                                       |

`waiting → checking → downloading → verifying → paired → online`。上报是尽力而为，允许跳步；`paired` 后等该节点当前连接的有效 hello，网页再按 ID 调用现有连接测试 `stat('.')`，验证成功才显示已上线。`failed / expired` 是本次尝试的终态。不在配对前插入 `machine_nodes`，不把安装码放进 URL、日志、模型或事件。配对后启动失败保留正式节点，提示修复而非再创建设备。重发码只在兑换时吊销旧令牌。

### Linux 交付协议

- Linux systemd、amd64/arm64；首批验证目标 Ubuntu 22.04/24.04、Debian 12/13、Rocky/Alma 9。安装器使用 Bash、curl、OpenSSL 等系统工具。`GET /api/machine/install-linux.sh` 下发由当前实例生成的脚本；`bash -s -- --code '<一次码>' --user dedicated|current|root`。默认 dedicated；当前账号模式不可默认为 root。公网仅 HTTPS/WSS，回环允许开发 HTTP。完整验证脚本下载成功再执行。
- 版本由实例固定，GitHub Releases 或运维指定的 HTTPS 镜像。`shiguang-machine-linux-{amd64,arm64}`、`SHA256SUMS`、`SHA256SUMS.sig`（RSA/SHA-256，公钥由实例固定）。验证签名、唯一文件名与哈希后才切换；缺失可信配置时明确报错，不下载 latest 或执行未验证文件。发布私钥不进仓库、不进 Worker。
- Go 二进制 `shiguang-machine pair --origin ORIGIN --state-dir DIR` 从标准输入读一次码，原子写私有凭据；`shiguang-machine run --state-dir DIR --workspace DIR` 启动。凭据不放进工作区。重装优先修复，禁止静默换绑。服务由 systemd 托管，重启恢复；默认卸载保留用户内容；远端解绑只撤销访问，绝不声称擦除磁盘。
- Go 首版发送 **现有 v2** hello（`protocolVersion:2,hostname,platform,nodeVersion,workspace,capabilities`），兼容六项 `list/read/write/exec/stat/read_artifact_bytes`；只声明实际实现。沿用 `rpc_request/rpc_response`、Bearer、文本 ping/pong、epoch 和指数退避。限制路径逃逸、输出、超时，断线不重放副作用。Go 与 Zod 必须用共同样例验证。现有 Node 路径仅用于迁移和对照，在 Go 实测放行前不移除。

## P1 · 独立验收的能力

1. SSH：先在 Worker 环境验证出站 TCP、SSH 主机指纹核对、密码和私钥、限时清理及安装结果。仅一次临时会话，不持久化凭据、不接入模型、不把 Worker 变成通用跳板。失败不得回退到跳过主机校验。验证未通过前只提供明确标示的本机 SSH 命令，不把复制叫作远程安装。
2. 更新：空闲才更新，可信固定版本、原子替换、健康检查失败回滚，不给 Bot 通用 sudo。启停/诊断/卸载与日常 RPC 分离。解绑保留工作区，清除仅在主机侧另行授权。
3. `browser` 操作、`browser.view` 限定浏览器画面、`desktop.open` 整个授权会话分别声明；不能以裁剪 VNC 冒充窗口隔离。Profile 仅在本机，可选临时隔离。只读观察不接受输入，接管后暂停同一设备相关自动化，关闭画面不交还，需显式交还；视图令牌短时、同源，像素不进普通 RPC、模型或存储。未实装不显示可用。
4. P2/P3 只保留 Companion 兼容性。未来完整客户端的设备授权独立于登录，默认关闭；只开放独立工作区，外部目录逐项授权，Shell 独立开关。

## P1 线协议 · 仅按客户端实际声明开放

管理接口相对上述 `/api/settings/capabilities/machines`。同一设备至多一个视图。管理 RPC 不加入模型工具。自动化使用独立的浏览器 Profile，绝不捕获用户现有桌面。扩展安装需要本机显式授权，Linux 首版不向云端提供通用安装包执行器。

| 用户动作   | Web → Worker                                                                                                                      | Worker → Go                                                                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 浏览器操作 | POST `/:id/browser`，复用 `MachineBrowserInput`，`spaceId` 1 持久、2 临时                                                         | `browser`，返回 `{text,spaces?}`。用户接管时禁止自动化；只允许手动交还                                                                                                    |
| 打开画面   | 同源登录 WS `/:id/view?kind=browser 或 desktop&mode=observe 或 control&space=1`（浏览器可选 2）                                   | `browser.view` 或 `desktop.open`，`{viewId,spaceId,mode}`，回 `{opened:true}`。设备用自身 Bearer 连接同源 `/api/machine/ws?viewId=...`。ID 仅关联，不能授权               |
| 显式交还   | POST `/:id/release`，`{}`                                                                                                         | `view.release`，`{}` → `{released:true}`。先停止输入，再释放本机锁。关闭或断开不交还                                                                                      |
| 自维护     | POST `/:id/maintenance`，`{action:'update' 或 'uninstall' 或 'enable_updates' 或 'disable_updates'}`，卸载需再传 `confirm:设备ID` | `maintenance`，`{action}` → `{accepted:true}`。只表示已受理，非卸载成功；云端撤销该节点凭据，保留工作区。管理面只允许固定动作。自动更新默认跟随实例，可关闭，忙时拒绝操作 |
| 升级源     | GET `/api/machine/release`，无配置返回 503                                                                                        | 仅公开 `{version,baseUrl}`；安装时固定公钥，禁止从后续更新响应获取信任根。签名、版本与架构核验后才允许替换                                                                |

画面通道最长 10 分钟，同时受登录过期、注销、连接代次与停用约束。下行仅单帧 JPEG 二进制，最大 4 MiB；上行只接受控制模式下的 JSON 文本（≤4 KiB），格式为 `{type:'click',x,y}`（0..1）、`{type:'key',key}`（少量命名键）、`{type:'text',text}`（至多 512 字符）、`{type:'scroll',delta}`（±1000）。输入与像素不落库、不进模型。控制权锁在机器，同设备相关自动化暂停，断线重开可主动交还。画面扩展由机器可选启用，浏览器只传单个目标标签页，桌面只传专属虚拟显示器。无桌面依赖的浏览器应能单独启用。

## 当前交付记录

- 基础路径：已接入真实设置页、临时会话、角色转换与精确路由。旧创建接口 `POST /api/settings/capabilities/machines` 返回 410。任务使用 `device_list` 枚举设备，`machine_*` 可选 `node_id`；未指定时绑定任务启动时的 Home。工具写入和执行禁止自动重放；浏览器任务工具 `machine_browser` 仅挂后台任务，同样按设备策略审批，不接受模型 `resume` 或伪造 `userControl`。
- Linux 客户端已通过 Go 竞态测试、双架构静态交叉编译、共享契约、模拟 WSS、签名安装沙盒以及可选的本地真实 Chromium / Xvfb 集成测试。**尚未发布签名产物或对真实 VPS 执行完整 systemd 安装**；见 [发布和运维说明](../../apps/machine/go/README.md)。实例未配置签名发行时仍走 Node.js ≥ 22 路径，不能将其当作零依赖交付。
- 自维护：已实现 Go 自动/手动更新请求、同前缀版本检查、状态锁与安装器 `maintenance.sh` 固定动作单元，更新使用本地原公钥与 SHA-256 验证并在启动失败时回滚。网页只能请求 `update / uninstall / enable_updates / disable_updates`；在线且受理后卸载才解绑，保留工作区和本机浏览器 Profile。测试验证了模拟 systemd、签名损坏、错误镜像、并发/忙碌、卸载与回滚；未验证真实 systemd 下的计划任务和真实升级。手动 CLI 升级仍需先停服。
- 可选可视化：`browser` / `browser.view` / `desktop.open` 使用独立的浏览器 Profile 或专属虚拟显示器，仅非 root 安装可通过 `--browser` / `--desktop` 显式启用。Worker 提供同源单设备短时视图与显式交还，前端默认观察、接管需点击、关闭不交还。已通过 Worker 视图/输入/注销/坏帧测试、模拟生命周期测试、真实 Chromium 快照/填表/点击/截帧与真实 Xvfb/XFCE 抓帧/输入测试；未在真实用户桌面或公网部署中验收，也不构成强系统沙箱。
- [离线 SSH PoC](../../apps/api/poc/worker-ssh/RESULTS.txt)：当前 `ssh2` 在 workerd 的动态 Wasm 初始化失败，未放行云端安装。现有 SSH 入口仅复制本机命令，不收凭据。设计稿中的模拟数据不是可用性声明。

## 交付门槛

先验证契约、状态机和路由，再验证最小 Linux 主机从复制命令到 hello、stat、重启、幂等重装和卸载。签名损坏、回连失败、主机离线、组件未安装不得伪报成功。跨编译不代表真机验收；发布、真实 SSH、桌面隔离与账号授权需要独立证据。只切换通过验证的路径，不默认开启未验证的能力。
