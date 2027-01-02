import { Hono } from "hono";
import { channelSchema } from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import { badRequest } from "../../lib/errors";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const channelRoutes = new Hono<AppEnv>();

const outboundStatusSchema = z.enum(["queued", "delivered", "retryable_failed", "unknown_outcome"]);
const outboundQuerySchema = z.strictObject({
  status: outboundStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const reconcileBodySchema = z.strictObject({
  action: z.enum(["confirm_delivered", "retry", "skip"]),
  note: z.string().trim().max(500).optional(),
  supports_dedupe: z.boolean().optional(),
});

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

channelRoutes.get("/api/channels/:channel/outbound", async (c) => {
  const channel = channelSchema.parse(c.req.param("channel"));
  const query = readQuery(c, outboundQuerySchema);
  const items = await getHub(c.env).listOutboundDeliveries({
    channel,
    ...(query.status ? { status: query.status } : {}),
    ...(query.limit ? { limit: query.limit } : {}),
  });
  return c.json({ items });
});

channelRoutes.post("/api/channels/:channel/outbound/:outboxId/reconcile", async (c) => {
  const channel = channelSchema.parse(c.req.param("channel"));
  const body = await readJson(c, reconcileBodySchema);
  const record = await getHub(c.env).reconcileOutboundDelivery({
    channel,
    outboxId: c.req.param("outboxId"),
    action: body.action,
    ...(body.note !== undefined ? { note: body.note } : {}),
    ...(body.supports_dedupe !== undefined ? { supportsDedupe: body.supports_dedupe } : {}),
  });
  return c.json({ delivery: record });
});
