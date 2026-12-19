import type { Env } from "../env";
import { connectorFetch } from "./connector-fetch";
import { runtimeConnectors } from "./runtime-config";

export interface EmailInput {
  to: string;
  subject: string;
  body: string;
  idempotencyKey: `approval:${string}`;
}

export interface EmailResult {
  ok: boolean;
  detail: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const sendEmail = async (env: Env, input: EmailInput): Promise<EmailResult> => {
  if (!EMAIL_PATTERN.test(input.to)) {
    return { ok: false, detail: `收件人邮箱不合法：${input.to}` };
  }
  const { emailKey, from, emailDisabled, view } = await runtimeConnectors(env);
  if (emailDisabled) return { ok: false, detail: "邮件发送已关闭。" };
  if (view.email.error) return { ok: false, detail: "请管理员重新录入邮件密钥。" };
  if (!emailKey) {
    if (view.email.enabled) return { ok: false, detail: "请管理员配置邮件密钥。" };
    return { ok: true, detail: "邮件已在本地模拟发送（未配置 RESEND_API_KEY）。" };
  }
  const response = await connectorFetch("https://api.resend.com/emails", {
    method: "POST",
    redirect: "manual",
    headers: {
      authorization: `Bearer ${emailKey}`,
      "content-type": "application/json",
      "Idempotency-Key": input.idempotencyKey,
    },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      from,
      to: [input.to],
      subject: input.subject,
      text: input.body,
    }),
  }).catch(() => null);
  if (!response) return { ok: false, detail: "邮件服务连接失败。" };
  if (!response.ok) {
    return { ok: false, detail: `邮件服务返回 ${response.status}` };
  }
  return { ok: true, detail: `邮件已发送至 ${input.to}。` };
};
