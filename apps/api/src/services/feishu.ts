import { constantTimeEqual } from "../lib/crypto";
import { connectorFetch } from "./connector-fetch";
import type { ResolvedFeishuSecrets } from "./runtime-config";

export interface FeishuWebhookEnvelope {
  type?: string;
  challenge?: string;
  token?: string;
  schema?: string;
  header?: {
    event_id?: string;
    event_type?: string;
    token?: string;
  };
  event?: {
    sender?: {
      sender_id?: {
        open_id?: string;
        user_id?: string;
      };
      sender_type?: string;
    };
    message?: {
      message_id?: string;
      chat_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
    };
  };
}

export interface ParsedFeishuInboundMessage {
  eventId: string;
  messageId: string;
  chatId: string;
  senderOpenId: string;
  text: string;
}

export const verifyFeishuWebhookToken = (
  payload: FeishuWebhookEnvelope,
  secrets: ResolvedFeishuSecrets,
): boolean => {
  const expected = secrets.verificationToken?.trim();
  if (!expected) return true;
  const provided = (payload.header?.token ?? payload.token ?? "").trim();
  return Boolean(provided && constantTimeEqual(provided, expected));
};

export const verifyFeishuSignature = async (
  rawBody: string,
  timestamp: string | undefined,
  nonce: string | undefined,
  signature: string | undefined,
  encryptKey: string | undefined,
): Promise<boolean> => {
  if (!encryptKey || !signature) return true;
  if (!timestamp || !nonce) return false;
  const data = new TextEncoder().encode(`${timestamp}${nonce}${encryptKey}${rawBody}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  return constantTimeEqual(hex, signature.toLowerCase());
};

export const parseFeishuInboundText = (
  payload: FeishuWebhookEnvelope,
): ParsedFeishuInboundMessage | null => {
  if (payload.header?.event_type !== "im.message.receive_v1") return null;
  const msg = payload.event?.message;
  const sender = payload.event?.sender;
  if (!msg || sender?.sender_type === "app") return null;
  // Single-user personal DM only.
  if (msg.chat_type && msg.chat_type !== "p2p") return null;
  if (msg.message_type !== "text" || !msg.content) return null;

  let text: string;
  try {
    const parsed = JSON.parse(msg.content) as { text?: unknown };
    text = typeof parsed.text === "string" ? parsed.text.trim() : "";
  } catch {
    return null;
  }
  if (!text) return null;

  const eventId = payload.header.event_id?.trim() || msg.message_id?.trim() || "";
  const messageId = msg.message_id?.trim() || eventId;
  const chatId = msg.chat_id?.trim() || "";
  const senderOpenId =
    sender?.sender_id?.open_id?.trim() || sender?.sender_id?.user_id?.trim() || "";
  if (!eventId || !chatId) return null;
  return { eventId, messageId, chatId, senderOpenId, text };
};

export interface FeishuSendResult {
  ok: boolean;
  dryRun?: boolean;
  messageId?: string;
  error?: string;
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

export const fetchFeishuTenantToken = async (
  appId: string,
  appSecret: string,
  now = Date.now(),
): Promise<string> => {
  const cached = tokenCache.get(appId);
  if (cached && cached.expiresAt > now + 60_000) return cached.token;

  const response = await connectorFetch(
    "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
    {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    throw new Error(`飞书鉴权返回 ${response.status}`);
  }
  const data = (await response.json()) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error(data.msg || "获取飞书 tenant_access_token 失败");
  }
  tokenCache.set(appId, {
    token: data.tenant_access_token,
    expiresAt: now + (data.expire ?? 7200) * 1000,
  });
  return data.tenant_access_token;
};

export const sendFeishuTextMessage = async (
  secrets: ResolvedFeishuSecrets,
  target: { receiveId: string; receiveIdType: "chat_id" | "open_id"; text: string },
  options?: { dryRun?: boolean },
): Promise<FeishuSendResult> => {
  if (!secrets.enabled) {
    return { ok: false, error: "飞书通道未启用" };
  }
  if (options?.dryRun || !secrets.appId || !secrets.appSecret) {
    return { ok: true, dryRun: true, messageId: `mock_feishu_${crypto.randomUUID()}` };
  }
  try {
    const token = await fetchFeishuTenantToken(secrets.appId, secrets.appSecret);
    const response = await connectorFetch(
      `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${target.receiveIdType}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: target.receiveId,
          msg_type: "text",
          content: JSON.stringify({ text: target.text }),
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const data = (await response.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: { message_id?: string };
    };
    if (!response.ok || (data.code !== undefined && data.code !== 0)) {
      return { ok: false, error: data.msg || `飞书发送返回 ${response.status}` };
    }
    return { ok: true, messageId: data.data?.message_id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "飞书发送失败" };
  }
};

export const testFeishuConnection = async (
  secrets: ResolvedFeishuSecrets,
): Promise<{ ok: boolean; detail?: string; error?: string }> => {
  if (!secrets.appId || !secrets.appSecret) {
    return { ok: false, error: "请先配置 App ID 与 App Secret" };
  }
  try {
    await fetchFeishuTenantToken(secrets.appId, secrets.appSecret);
    return { ok: true, detail: "飞书 tenant_access_token 获取成功" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "飞书连接失败" };
  }
};
