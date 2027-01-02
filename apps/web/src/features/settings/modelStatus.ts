import type { ModelFailureReason, ModelStatus } from "@shiguang/shared";

const reasonLabels: Record<ModelFailureReason, string> = {
  not_configured: "尚未配置模型",
  auth_failed: "密钥验证失败，请检查密钥",
  invalid_model: "模型名称无效，请检查模型名称",
  insufficient_balance: "模型服务余额不足",
  daily_limit: "已达到每日用量上限",
  rate_limited: "请求过于频繁",
  unavailable: "模型服务暂时不可用",
};

export function modelStatusText(status?: ModelStatus) {
  if (!status || status.availability === "ready") return null;
  const fallback = {
    unconfigured: "尚未配置模型",
    unverified: "模型尚未验证，请测试连接",
    blocked: "模型暂时不可用",
  }[status.availability];
  const message = (status.reason && reasonLabels[status.reason]) || fallback;
  return status.retry_after ? message + "，请在 " + status.retry_after + " 秒后重试" : message;
}
