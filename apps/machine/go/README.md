# Linux Machine · 发布与接入

基础客户端是无 CGO 的 Linux 可执行文件。每台服务器各装一份，只向自己的拾光实例发起 HTTPS 和 WSS 连接，不开入站端口。没有 Machine 也能使用拾光。参见 [接入协议](../../../docs/arch/MACHINE-ONBOARDING.md)。

## 部署者：启用签名安装包

1. 从独立可信渠道取得发布公钥和已审核版本。如果自行发布，在 GitHub 的受保护 `machine-release` Environment 中配置 RSA 私钥 Secret `MACHINE_SIGNING_KEY` 及 PEM 公钥变量 `MACHINE_RELEASE_PUBLIC_KEY`。公钥格式为 `BEGIN PUBLIC KEY`。**绝不将私钥配置到 Worker、VPS、前端或仓库**。
2. 从 `main` 手动触发 `Signed Linux Machine release`，输入 `vX.Y.Z`。工作流运行测试、交叉编译并创建 `machine-vX.Y.Z` 草稿。核对签名、产物、对应提交和版本，再由维护者决定是否发布。草稿不对匿名安装器开放。
3. 给 Worker 配置下列变量，版本要与二进制 `version` 的输出完全一致。部署后从设备页获取命令，不能把本地预览的 `localhost` 地址拿到 VPS 上运行。

| 变量                         | 含义                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `MACHINE_RELEASE_VERSION`    | 固定版本，例如 `v0.1.0`，不是 `latest`                                           |
| `MACHINE_RELEASE_PUBLIC_KEY` | 经独立核实的 RSA PEM 公钥，允许真实换行或 `\n`                                   |
| `MACHINE_RELEASE_BASE_URL`   | 可选，含版本的 HTTPS 目录；默认指向上游 GitHub Release。派生仓库或私有镜像须覆盖 |

目录包含 `shiguang-machine-linux-amd64`、`shiguang-machine-linux-arm64`、`SHA256SUMS` 及其 RSA SHA-256 二进制签名 `SHA256SUMS.sig`。镜像只负责传输，无权决定版本或信任根。验证失败时不会退回未签名程序。未启用签名发行的实例仍提供旧 Node.js ≥ 22 过渡脚本，按非 root 安装账号运行；两条路径不能直接覆盖彼此的 systemd 单元。

## 用户：添加机器

目标机需 Linux amd64/arm64、systemd、Bash、curl、ca-certificates、OpenSSL、coreutils、util-linux、awk；独立账号模式还要有 useradd、runuser 等系统管理工具。无需安装 Go、Node.js 或 Docker。公网实例必须使用 HTTPS，反向代理应允许 `/api/machine/ws` 升级。

在「设置 → 能力 → 设备」选择用途，复制命令到目标主机。命令包含十分钟有效的一次码，只在可信终端使用，注意终端历史和进程参数可见性，不要贴入工单或聊天。若选择「本机 SSH 命令」，请在自己的类 Unix 终端执行并核实 SSH 主机指纹；网站不处理密码或私钥。选择角色不会自动获得系统权限。

| 运行身份         | 安装方式                                                  | 数据根目录                        |
| ---------------- | --------------------------------------------------------- | --------------------------------- |
| 独立账号（默认） | 管理员安装，服务使用专用非特权账号 `shiguang-machine`     | `/var/lib/shiguang-machine`       |
| 当前账号         | 非 root 终端，systemd 用户服务；开机常驻需系统允许 linger | `~/.local/share/shiguang-machine` |
| root             | 仅明确二次确认，系统级权限                                | `/var/lib/shiguang-machine`       |

`workspace/` 是工作区，`state/credentials.json` 是私有凭据。文件 API 受工作区约束，但 Shell 具备运行账号的实际权限，不能把目录检查当作隔离沙箱。Root 模式仅适用于准备完全交付的机器。服务可用不等于云端已验证，网页对目标 ID 执行 `stat('.')` 后才确认接入成功。

## 可选浏览器与虚拟桌面

默认不安装可视化能力。安装命令可在高级选项中显式加入 `--browser` 和/或 `--desktop`，只允许非 root 服务；root 模式不开放这两项。安装器只检查依赖、写入 `$data/features.env` 并放行 `visual/`，不安装系统包，不自动提权。先在主机上用包管理器安装：

- 浏览器：原生 `/usr/bin/chromium`、`/usr/bin/chromium-browser` 或 `/usr/bin/google-chrome`（任一）。使用私有无头 Profile 和 CDP 管道，不连接用户正在使用的浏览器。
- 虚拟桌面：`/usr/bin/Xvfb`、`/usr/bin/xfce4-session`、`/usr/bin/dbus-run-session`，Ubuntu/Debian 包为 `xvfb xfce4 dbus-daemon`（或等效的 XFCE 组件）。只在专属虚拟显示器运行，不读取真实用户桌面、外部 `DISPLAY` 或 DBus。它提供受控图形会话，不是强隔离沙箱。

浏览器、浏览器画面 `browser.view`、桌面画面 `desktop.open` 和显式交还 `view.release` 分别声明，只有客户端真实可用时才出现。用户观察与接管均在拾光设备页进行；关闭画面/断线不会自动交还控制权，用户必须显式交还后自动化才能继续。像素与控制事件只走短时视图通道，不进入任务上下文、数据库或日志。给已有安装补开能力时先运行同一安装器的 `--action stop`，再用新配对命令（保留原身份参数与 `--confirm-root` 如需）加入模块开关执行安装；不要编辑 unit。可在设备高级选项管理自动更新及卸载。

## 维护和恢复

使用与安装时相同的账号、同一实例的 `/api/machine/install-linux.sh`，先下载并审阅脚本；保留原来的 `--user` 选择，维护时用 `--action` 替换配对参数。root 模式仍需 `--confirm-root`。

- `status`、`doctor`：检查服务和本机状态。`doctor` 不进行云端验证。`start`、`stop`、`restart` 管理本机单元 `shiguang-machine.service`。当前账号模式使用用户单元。
- `repair`：保留既有凭据修复服务。验证码尚未兑换时，在设备页重新取码；兑换成功但服务启动异常时先修复，不要重复创建设备。换绑需显式重新配对，默认不会接管已绑定其他实例的设备。
- `update`：手动升级先确认无在途任务或打开的浏览器/桌面画面并 `--action stop`，升级完成会再次尝试启动。自动更新默认跟随当前实例的签名版本，可在设备页关闭或重新开启；忙碌或有视图/用户接管时不会执行，稍后重试。实例只在自己的版本化目录前缀下接受严格递增的 `vX.Y.Z`（默认 GitHub `machine-vX.Y.Z`，自定义镜像需使用版本目录，固定非版本化 URL 不参与自动升级）。更新器在隔离目录重新验签、核对版本和架构，启动失败会恢复旧版本并保留日志；只验证本机服务存活，云端设备页仍需重新 hello 才能确认。系统包（Chromium、XFCE）不会自动升级。随机检查不是后台常驻监控任务。
- `uninstall`：删除本机服务、程序和连接凭据，保留 `workspace/` 以及 `visual/` 下的浏览器 Profile/用户数据。网页卸载确认后先受理请求，再由本机维护单元执行；仅网页解绑不会删除主机文件，也不存在远程清空工作区的操作。若卸载时服务被提前停止，先用 `--action repair` 恢复再重试。

## 开发与测试

从此目录在 Linux 上使用 Go 1.25+ 运行 `go mod verify`、`go vet ./...`、`go test -race ./...`。协议样例 `testdata/protocol.json` 同时由 Go 与 `packages/shared` 测试读取。发布构建使用 `CGO_ENABLED=0` 和 `-ldflags '-s -w -X main.version=vX.Y.Z'`。签名安装沙盒在 `apps/api` 下用 `pnpm exec vitest run --root ../.. apps/api/test/machine-installer.test.ts` 单独执行，避免在 workerd 内启动宿主进程。沙盒不会注册真实服务或改系统账号。

默认测试使用模拟画面与控制端，不启动浏览器/X 服务器。装有对应组件的 Linux 环境可另行运行 `SHIGUANG_VISUAL_REAL=1 SHIGUANG_TEST_CHROME=/path/to/chrome go test -run '^TestRealVisual$/^browser$' .` 验证真实 Chromium 的独立 Profile 抓图与快照/填表/点击；`SHIGUANG_VISUAL_REAL=1 go test -run '^TestRealVisual$/^desktop$' .` 启动仅属于该测试的 Xvfb/XFCE，验证抓帧和输入并退出。容器中若 `/tmp/.X11-unix` 为只读（如 WSLg），请在该测试的挂载命名空间内提供可写的 1777 目录；不要改动系统桌面会话。
