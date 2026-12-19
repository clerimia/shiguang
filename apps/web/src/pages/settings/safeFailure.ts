import { ApiRequestError } from "@/lib/api";

export function safeFailure(error: unknown) {
  const message = error instanceof ApiRequestError ? error.message : error;
  if (typeof message === "string") {
    if (/服务返回 (401|403)$/.test(message)) return "鉴权失败";
    if (/服务返回 3\d\d$/.test(message)) return "重定向已拒收";
    if (message.includes("更换服务地址")) return "更换服务地址时请重新录入密钥";
    if (message.includes("域名未验证")) return "发件域名未验证或未获授权";
    if (message.includes("请配置") || message.includes("解密") || message.includes("重新录入"))
      return "请重新录入密钥";
    if (message.includes("超时")) return "连接超时";
    if (message.includes("配置已更新")) return "配置已更新，请刷新后重试";
  }
  return "请求失败，请检查配置后重试";
}
