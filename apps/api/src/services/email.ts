import type { Env } from "../env";

export interface EmailInput {
  to: string;
  subject: string;
  body: string;
  idempotencyKey?: string;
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
  if (!env.RESEND_API_KEY) {
    console.log("[shiguang] email simulated", { to: input.to, subject: input.subject });
    return { ok: true, detail: "邮件已在本地模拟发送（未配置 RESEND_API_KEY）。" };
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
      ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}),
    },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      from: env.EMAIL_FROM ?? "ShiGuang <hello@example.com>",
      to: [input.to],
      subject: input.subject,
      text: input.body,
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    return { ok: false, detail: `邮件服务返回 ${response.status}：${detail.slice(0, 300)}` };
  }
  return { ok: true, detail: `邮件已发送至 ${input.to}。` };
};
