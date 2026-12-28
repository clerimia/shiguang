# Cloudflare Artifacts 适合存拾光的静态交付物吗？

2026-12-27 · 调研笔记，非 RFC 或产品决定

**建议：保留 DO SQLite + 私有 R2 作为正式交付存储。** Cloudflare Artifacts 的优势是让源码项目可以继续用 Git 开发，不是把文件变成可分享的网页。即使单文件 HTML 含脚本，也应分开处理文件存储、预览隔离和分享授权。

## 官方文档核实

- **读写**：[Artifacts](https://developers.cloudflare.com/artifacts/) 保存版本化文件树。用仓库令牌通过 [Git smart HTTP](https://developers.cloudflare.com/artifacts/api/git-protocol/) `clone`、`fetch`、`pull`、`push`；修改文件通常要提交并推送，不是按对象键 `PUT`。[Workers 绑定](https://developers.cloudflare.com/artifacts/api/workers-binding/) 可直接 `readTree`、`readFile({ ref, path })`，按提交 ID 取确定版本，无须克隆。
- **网页与运行时**：[SDK](https://developers.cloudflare.com/artifacts/guides/artifacts-sdk/) 提供可嵌入的仓库浏览、文件查看和差异视图，不等于托管 HTML 网站。推送本身不提供应用运行时；要自动部署或获得分支预览网址，需另接 [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/artifacts-integration/)。
- **仓库链接不能直接当匿名分享链接**：`.git` 是需鉴权的 Git 端点。[浏览器 `/content` 接口](https://developers.cloudflare.com/artifacts/api/rest-api/#browser-and-cors-access) 虽支持跨域读取原始文件，但要求仓库级 Bearer 请求头，不接受 Cookie、Basic 或查询参数令牌。给出读令牌也会开放该仓库的目录和提交历史，而非仅一份文件。
- **私有对象服务**：[R2 桶默认不公开](https://developers.cloudflare.com/r2/buckets/public-buckets/)。[Worker 绑定](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) 可按键 `put`、`get`，支持流式响应和范围读取。也可签发[预签名 GET 链接](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)，限定单个对象，效期 1 秒至 7 天，持有链接者在有效期内均可访问。

## 容量与价格

以下为美元，仅比较存储与操作费；两者的操作计量单位不同。

| 项目                                                                                                                                               | Cloudflare Artifacts                                                                                                                                                   | R2 Standard                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [Git 限制](https://developers.cloudflare.com/artifacts/platform/limits/) / [对象限制及脚注](https://developers.cloudflare.com/r2/platform/limits/) | 单文件 32 MiB，ZIP 等已压缩文件略低于上限也可能被拒；单次推送 64 MiB、最多 5 万个 Git 对象。Free 每仓 32 MB、账户 100 MB、最多 1,000 仓；Paid 新仓 1 GB、账户默认 1 TB | 单次上传约 4.995 GiB，分片后单对象约 4.995 TiB；经 Worker 上传另受请求体限制                                                            |
| [Artifacts 价格](https://developers.cloudflare.com/artifacts/platform/pricing/) / [R2 价格](https://developers.cloudflare.com/r2/pricing/)         | Free 每日 1,000 次操作；Paid 每月含 1 GB·月和 1 万次操作，超出后 $0.50/GB·月、$0.15/千次。每次推送或克隆计 1 次，读文件等每 100 次计 1 次                              | 每月含 10 GB·月、100 万次 A 类和 1,000 万次 B 类操作。超出后 $0.015/GB·月，写入等 A 类 $4.50/百万次，读取等 B 类 $0.36/百万次；出网免费 |

[R2 已公告调价](https://developers.cloudflare.com/r2/pricing/#r2-pricing)：Standard 按量付费存储将升至 $0.0185/GB·月，新订或重订自 2027-01-01 起，已有订阅自 2027-03-15 起；合同客户按原价至续约。

## 对拾光的建议

- **文档、源码快照、ZIP**：沿用[显式发布与不可变版本](../arch/STORAGE.md#45-artifacts-显式原子交付与不可变版本链)，轻文本放 DO SQLite，大文件和二进制按版本存 R2。只有需要分支、差异或继续克隆开发的源码项目才考虑另用 Git 仓库，正式交付仍保留独立快照。
- **带脚本的单文件 HTML**：默认作为文件下载。需要交互预览时，用不带主应用凭据的独立源和沙箱 iframe，仅按需允许脚本，不授予同源权限，配合 CSP 限制外连。脚本在浏览器运行，不必为每份 HTML 部署一个 Worker。
- **分享**：临时下载可选 R2 预签名 GET；若要随时撤回或分享在线预览，建议由 Worker 逐次校验绑定到具体版本的分享凭证，再返回内容，不公开桶或分发仓库令牌。
