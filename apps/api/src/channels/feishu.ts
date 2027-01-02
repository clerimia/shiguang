import type { OutboxMessage } from "@shiguang/shared";
import { operatingModeError } from "../durable/recovery-mode";
import { constantTimeEqual } from "../lib/crypto";
import { connectorFetch } from "../services/connector-fetch";
import type { ResolvedFeishuSecrets } from "../services/runtime-config";
import {
  extractOutboxPlainText,
  type ChannelAdapter,
  type ChannelOutboundDeps,
  type ChannelOutboundResult,
  type ChannelWebhookOutcome,
  type ChannelWebhookRequest,
  type OutboundErrorKind,
} from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface FeishuWebhookEnvelope {
  encrypt?: string;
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
  if (!encryptKey) return true;
  if (!timestamp || !nonce || !signature) return false;
  const data = encoder.encode(`${timestamp}${nonce}${encryptKey}${rawBody}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  return constantTimeEqual(hex, signature.toLowerCase());
};

/**
 * Decrypts Feishu AES-256-CBC webhook payloads (`{ encrypt: "<base64>" }`)
 * using Web Crypto (`SHA-256(encryptKey)` key, 16-byte IV prefix).
 */
export const decryptFeishuPayload = async (
  encryptBase64: string,
  encryptKey: string,
): Promise<FeishuWebhookEnvelope> => {
  const keyHash = await crypto.subtle.digest("SHA-256", encoder.encode(encryptKey));
  const binary = atob(encryptBase64);
  const raw = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (raw.length <= 16) {
    throw new Error("飞书加密事件体长度无效");
  }
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const cryptoKey = await crypto.subtle.importKey("raw", keyHash, { name: "AES-CBC" }, false, [
    "decrypt",
  ]);
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, ciphertext);
  const parsed = JSON.parse(decoder.decode(plainBuf)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("飞书解密事件体无效");
  }
  return parsed as FeishuWebhookEnvelope;
};

export const parseFeishuInboundText = (
  payload: FeishuWebhookEnvelope,
): ParsedFeishuInboundMessage | null => {
  if (payload.header?.event_type !== "im.message.receive_v1") return null;
  const msg = payload.event?.message;
  const sender = payload.event?.sender;
  // Single-user personal DM only: require explicit p2p chat_type and human user sender_type.
  if (!msg || sender?.sender_type !== "user") return null;
  if (msg.chat_type !== "p2p") return null;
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
  httpStatus?: number;
  feishuCode?: number;
  retryAfter?: string | null;
  stage?: "auth" | "send";
  errorKind?: OutboundErrorKind;
}

const FEISHU_RATE_LIMIT_CODES = new Set([99991400, 11232]);

const classifyFeishuTransportError = (
  error: unknown,
  stage: "auth" | "send",
): OutboundErrorKind => {
  if (stage === "auth") return "network_disconnect";
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    return "timeout";
  }
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (/abort|timeout|timed?\s*out/i.test(name) || /timeout|timed?\s*out/i.test(message)) {
    return "timeout";
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|offline|network\s*disconnect/i.test(message)) {
    return "network_disconnect";
  }
  return "lost_receipt";
};

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

export const fetchFeishuTenantToken = async (
  appId: string,
  appSecret: string,
  now = Date.now(),
): Promise<string> => {
  const cacheKey = `${appId}:${appSecret}`;
  const cached = tokenCache.get(cacheKey);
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
  tokenCache.set(cacheKey, {
    token: data.tenant_access_token,
    expiresAt: now + (data.expire ?? 7200) * 1000,
  });
  return data.tenant_access_token;
};

export const sendFeishuTextMessage = async (
  secrets: ResolvedFeishuSecrets,
  target: { receiveId: string; receiveIdType: "chat_id" | "open_id"; text: string },
  options?: {
    dryRun?: boolean;
    dedupeKey?: string | null;
    shouldStop?: () => boolean | Promise<boolean>;
  },
): Promise<FeishuSendResult> => {
  if (!secrets.enabled) {
    return {
      ok: false,
      error: "飞书通道未启用",
      stage: "auth",
      errorKind: "client_error",
    };
  }
  if (options?.shouldStop && (await options.shouldStop())) {
    throw operatingModeError();
  }
  if (options?.dryRun || !secrets.appId || !secrets.appSecret) {
    return { ok: true, dryRun: true, messageId: `mock_feishu_${crypto.randomUUID()}` };
  }

  let token: string;
  try {
    token = await fetchFeishuTenantToken(secrets.appId, secrets.appSecret);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "飞书鉴权失败",
      stage: "auth",
      errorKind: classifyFeishuTransportError(error, "auth"),
    };
  }

  const body: Record<string, string> = {
    receive_id: target.receiveId,
    msg_type: "text",
    content: JSON.stringify({ text: target.text }),
  };
  const trimmedDedupe = options?.dedupeKey?.trim();
  if (trimmedDedupe) {
    body.uuid = trimmedDedupe.slice(0, 50);
  }

  if (options?.shouldStop && (await options.shouldStop())) {
    throw operatingModeError();
  }
  try {
    const response = await connectorFetch(
      `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${target.receiveIdType}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const retryAfter = response.headers.get("retry-after");
    const rawText = await response.text();
    type FeishuSendBody = {
      code?: number;
      msg?: string;
      data?: { message_id?: string };
    };
    let data: FeishuSendBody | null = null;
    if (rawText) {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as FeishuSendBody;
        }
      } catch {
        data = null;
      }
    }

    if (
      response.status === 429 ||
      (data?.code !== undefined && FEISHU_RATE_LIMIT_CODES.has(data.code))
    ) {
      return {
        ok: false,
        httpStatus: response.status,
        ...(data?.code !== undefined ? { feishuCode: data.code } : {}),
        retryAfter,
        stage: "send",
        errorKind: "rate_limit",
        error: data?.msg || `飞书限流 ${response.status}`,
      };
    }

    if (response.status === 502 || response.status === 504) {
      return {
        ok: false,
        httpStatus: response.status,
        ...(data?.code !== undefined ? { feishuCode: data.code } : {}),
        retryAfter,
        stage: "send",
        errorKind: "lost_receipt",
        error: data?.msg || `飞书网关响应异常 ${response.status}`,
      };
    }

    if (response.status === 503) {
      return {
        ok: false,
        httpStatus: response.status,
        ...(data?.code !== undefined ? { feishuCode: data.code } : {}),
        retryAfter,
        stage: "send",
        errorKind: "server_error",
        error: data?.msg || `飞书服务暂不可用 ${response.status}`,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        httpStatus: response.status,
        ...(data?.code !== undefined ? { feishuCode: data.code } : {}),
        retryAfter,
        stage: "send",
        errorKind: response.status >= 500 ? "lost_receipt" : "client_error",
        error: data?.msg || `飞书发送返回 ${response.status}`,
      };
    }

    if (!data) {
      return {
        ok: false,
        httpStatus: response.status,
        stage: "send",
        errorKind: "lost_receipt",
        error: "飞书返回成功状态但回执无法解析",
      };
    }

    if (data.code !== undefined && data.code !== 0) {
      return {
        ok: false,
        httpStatus: response.status,
        feishuCode: data.code,
        stage: "send",
        errorKind: "client_error",
        error: data.msg || `飞书返回错误码 ${data.code}`,
      };
    }

    const messageId = data.data?.message_id?.trim();
    if (!messageId) {
      return {
        ok: false,
        httpStatus: response.status,
        stage: "send",
        errorKind: "lost_receipt",
        error: "飞书返回成功状态但缺少 message_id 回执",
      };
    }

    return { ok: true, httpStatus: response.status, messageId };
  } catch (error) {
    return {
      ok: false,
      stage: "send",
      errorKind: classifyFeishuTransportError(error, "send"),
      error: error instanceof Error ? error.message : "飞书发送失败",
    };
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

const readHeader = (
  headers: Record<string, string | undefined>,
  name: string,
): string | undefined => {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
};

export const parseFeishuWebhookRequest = async (
  input: ChannelWebhookRequest,
  secrets: ResolvedFeishuSecrets,
): Promise<ChannelWebhookOutcome> => {
  let rawObj: unknown;
  try {
    rawObj = JSON.parse(input.rawBody);
  } catch {
    return {
      kind: "rejected",
      status: 400,
      bodyJson: JSON.stringify({ error: { code: "BAD_REQUEST", message: "无效的飞书事件体" } }),
    };
  }
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    return {
      kind: "rejected",
      status: 400,
      bodyJson: JSON.stringify({ error: { code: "BAD_REQUEST", message: "无效的飞书事件体" } }),
    };
  }

  let envelope = rawObj as FeishuWebhookEnvelope;
  if (!secrets.enabled) {
    return {
      kind: "rejected",
      status: 403,
      bodyJson: JSON.stringify({
        error: { code: "CHANNEL_DISABLED", message: "飞书通道未启用" },
      }),
    };
  }

  const encryptKey = secrets.encryptKey?.trim();
  const verificationToken = secrets.verificationToken?.trim();
  if (!encryptKey && !verificationToken) {
    return {
      kind: "rejected",
      status: 403,
      bodyJson: JSON.stringify({
        error: { code: "CHANNEL_NOT_CONFIGURED", message: "飞书通道尚未完成校验配置" },
      }),
    };
  }

  const signature = readHeader(input.headers, "x-lark-signature");
  const timestamp = readHeader(input.headers, "x-lark-request-timestamp");
  const nonce = readHeader(input.headers, "x-lark-request-nonce");

  if (encryptKey) {
    const sigValid = await verifyFeishuSignature(
      input.rawBody,
      timestamp,
      nonce,
      signature,
      encryptKey,
    );
    if (!sigValid) {
      return {
        kind: "rejected",
        status: 403,
        bodyJson: JSON.stringify({
          error: { code: "INVALID_SIGNATURE", message: "飞书签名校验失败" },
        }),
      };
    }
    if (typeof envelope.encrypt !== "string") {
      return {
        kind: "rejected",
        status: 403,
        bodyJson: JSON.stringify({
          error: { code: "ENCRYPTION_REQUIRED", message: "飞书事件需要加密传输" },
        }),
      };
    }
  }

  if (typeof envelope.encrypt === "string") {
    if (!encryptKey) {
      return {
        kind: "rejected",
        status: 403,
        bodyJson: JSON.stringify({
          error: { code: "MISSING_ENCRYPT_KEY", message: "未配置飞书 Encrypt Key" },
        }),
      };
    }
    try {
      envelope = await decryptFeishuPayload(envelope.encrypt, encryptKey);
    } catch {
      return {
        kind: "rejected",
        status: 403,
        bodyJson: JSON.stringify({
          error: { code: "DECRYPT_FAILED", message: "飞书事件解密失败" },
        }),
      };
    }
  }

  if (!verifyFeishuWebhookToken(envelope, secrets)) {
    return {
      kind: "rejected",
      status: 403,
      bodyJson: JSON.stringify({
        error: { code: "INVALID_TOKEN", message: "飞书 token 校验失败" },
      }),
    };
  }

  if (envelope.type === "url_verification" && typeof envelope.challenge === "string") {
    return {
      kind: "challenge",
      status: 200,
      bodyJson: JSON.stringify({ challenge: envelope.challenge }),
    };
  }

  const allowedOpenId = secrets.allowedOpenId?.trim();
  if (!secrets.appId?.trim() || !secrets.appSecret?.trim() || !allowedOpenId) {
    return {
      kind: "rejected",
      status: 403,
      bodyJson: JSON.stringify({
        error: { code: "CHANNEL_NOT_CONFIGURED", message: "飞书通道配置不完整" },
      }),
    };
  }

  const inbound = parseFeishuInboundText(envelope);
  if (!inbound) {
    return { kind: "ignored", status: 200, bodyJson: JSON.stringify({ ok: true, ignored: true }) };
  }
  if (!inbound.senderOpenId || !constantTimeEqual(inbound.senderOpenId, allowedOpenId)) {
    return {
      kind: "ignored",
      status: 200,
      bodyJson: JSON.stringify({ ok: true, ignored: "unauthorized_sender" }),
    };
  }

  return {
    kind: "inbound",
    message: {
      channel: "feishu",
      externalEventId: inbound.eventId,
      clientEventId: `feishu_${inbound.eventId}`.slice(0, 120),
      text: inbound.text,
      chatId: inbound.chatId,
      senderId: inbound.senderOpenId,
      messageId: inbound.messageId,
      triggerSource: "feishu_dm",
      // Persist only non-sensitive metadata (no raw message text, tokens, or secrets).
      rawPayload: {
        ...(envelope.schema ? { schema: envelope.schema } : {}),
        ...(envelope.header?.event_type ? { event_type: envelope.header.event_type } : {}),
        ...(envelope.event?.message?.chat_type
          ? { chat_type: envelope.event.message.chat_type }
          : {}),
        ...(envelope.event?.message?.message_type
          ? { message_type: envelope.event.message.message_type }
          : {}),
      },
    },
  };
};

export const feishuChannelAdapter: ChannelAdapter<ResolvedFeishuSecrets> = {
  id: "feishu",
  root: {
    channel: "feishu",
    taskId: "main:feishu",
    runId: "main:feishu",
    title: "主对话（飞书）",
    outboxChannel: "chat:feishu",
    defaultTriggerSource: "feishu_dm",
  },
  parseWebhook: parseFeishuWebhookRequest,
  async deliverOutbound(
    message: OutboxMessage,
    deps: ChannelOutboundDeps<ResolvedFeishuSecrets>,
  ): Promise<ChannelOutboundResult> {
    if (message.target_channel !== "chat:feishu") {
      return { status: "skipped" };
    }
    const text = extractOutboxPlainText(message, { publicBaseUrl: deps.publicBaseUrl });
    if (!text) return { status: "skipped" };

    const secrets = deps.secrets;
    if (!secrets) {
      return {
        status: "failed",
        stage: "auth",
        errorKind: "client_error",
        error: "缺少飞书凭据配置",
      };
    }
    const target = await deps.getLastInboundTarget("feishu");
    if (deps.shouldStop && (await deps.shouldStop())) {
      throw operatingModeError();
    }
    const receiveId = target?.chat_id || secrets.allowedOpenId;
    const receiveIdType = target?.chat_id ? "chat_id" : "open_id";
    if (!receiveId) {
      const error = "缺少飞书回复目标 chat_id / allowed_open_id";
      await deps.recordOutboundEvent({
        channel: "feishu",
        externalEventId: message.id,
        chatId: null,
        outboxId: message.id,
        status: "failed",
        error,
      });
      return {
        status: "failed",
        stage: "auth",
        errorKind: "client_error",
        error,
      };
    }

    const result = await sendFeishuTextMessage(
      secrets,
      { receiveId, receiveIdType, text },
      {
        ...(deps.dryRun ? { dryRun: true } : {}),
        dedupeKey: deps.dedupeKey,
        ...(deps.shouldStop ? { shouldStop: deps.shouldStop } : {}),
      },
    );
    if (deps.shouldStop && (await deps.shouldStop())) {
      throw operatingModeError();
    }
    await deps.recordOutboundEvent({
      channel: "feishu",
      externalEventId: message.id,
      chatId: receiveId,
      outboxId: message.id,
      status: result.ok ? "sent" : "failed",
      error: result.error ?? null,
      payload: { dryRun: result.dryRun, messageId: result.messageId },
    });
    if (result.ok) {
      await deps.markOutboxSent([message.id]);
      return {
        status: "sent",
        externalMessageId: result.messageId ?? null,
        targetId: receiveId,
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        ...(result.dryRun ? { dryRun: true } : {}),
      };
    }
    return {
      status: "failed",
      targetId: receiveId,
      error: result.error ?? "飞书发送失败",
      ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
      ...(result.feishuCode !== undefined ? { providerCode: result.feishuCode } : {}),
      ...(result.retryAfter !== undefined ? { retryAfter: result.retryAfter } : {}),
      ...(result.stage ? { stage: result.stage } : {}),
      ...(result.errorKind ? { errorKind: result.errorKind } : {}),
    };
  },
};
