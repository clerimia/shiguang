import { Hono } from "hono";
import { getHub } from "../../durable/user-hub";
import { badRequest } from "../../lib/errors";
import type { FeishuWebhookEnvelope } from "../../services/feishu";
import type { AppEnv } from "../types";

export const channelRoutes = new Hono<AppEnv>();

/**
 * Public Feishu personal DM webhook endpoint.
 * Verified inside UserHub DO against the encrypted verification token.
 */
channelRoutes.post("/api/channels/feishu/webhook", async (c) => {
  const payload = (await c.req.json().catch(() => null)) as FeishuWebhookEnvelope | null;
  if (!payload || typeof payload !== "object") {
    throw badRequest("无效的飞书事件体");
  }
  const result = await getHub(c.env).handleFeishuWebhook(payload);
  return c.body(result.bodyJson, result.status as 200 | 403 | 500, {
    "content-type": "application/json; charset=utf-8",
  });
});
