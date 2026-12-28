import { Hono } from "hono";
import { getHub } from "../../durable/user-hub";
import { badRequest } from "../../lib/errors";
import type { AppEnv } from "../types";

export const channelRoutes = new Hono<AppEnv>();

/**
 * Public Feishu personal DM webhook endpoint.
 * Preserves the exact raw body for SHA-256 signature verification inside UserHub DO.
 */
channelRoutes.post("/api/channels/feishu/webhook", async (c) => {
  const rawBody = await c.req.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw badRequest("无效的飞书事件体");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw badRequest("无效的飞书事件体");
  }
  const headers: Record<string, string | undefined> = {
    "x-lark-request-timestamp": c.req.header("x-lark-request-timestamp"),
    "x-lark-request-nonce": c.req.header("x-lark-request-nonce"),
    "x-lark-signature": c.req.header("x-lark-signature"),
  };
  const result = await getHub(c.env).handleFeishuWebhook({ rawBody, headers });
  return c.body(result.bodyJson, result.status as 200 | 400 | 403 | 500, {
    "content-type": "application/json; charset=utf-8",
  });
});
