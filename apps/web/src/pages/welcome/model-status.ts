import type { ModelAvailability, ModelUnavailableReason } from "@shiguang/shared";

export const MODEL_AVAILABILITY_META: Record<
  ModelAvailability,
  { label: string; tone: "muted" | "warning" | "success" | "error" }
> = {
  unconfigured: { label: "未配置", tone: "muted" },
  unverified: { label: "待验证", tone: "warning" },
  ready: { label: "已就绪", tone: "success" },
  blocked: { label: "暂不可用", tone: "error" },
};

export const MODEL_REASON_META: Record<
  ModelUnavailableReason,
  { label: string; action: string; focus?: "key" | "model" | "budget" }
> = {
  not_configured: { label: "未配置密钥", action: "录入密钥并测试保存", focus: "key" },
  auth_failed: { label: "鉴权失败", action: "重新录入密钥并核对端点", focus: "key" },
  invalid_model: { label: "模型无效", action: "更换可用模型或端点", focus: "model" },
  insufficient_balance: { label: "余额不足", action: "补充余额或切换服务商" },
  daily_limit: { label: "已达日上限", action: "调整每日 Token 上限", focus: "budget" },
  rate_limited: { label: "触发限流", action: "稍后重试" },
  unavailable: { label: "服务异常", action: "检查网络后重新测试" },
};

export const isManualFixModelReason = (reason?: ModelUnavailableReason): boolean =>
  reason === "not_configured" ||
  reason === "auth_failed" ||
  reason === "invalid_model" ||
  reason === "insufficient_balance";

export const formatRetryAfter = (seconds?: number): string | null => {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds >= 60) return `${Math.ceil(seconds / 60)} 分钟后再试`;
  return `${Math.ceil(seconds)}s 后再试`;
};
