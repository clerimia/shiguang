import { Hono } from "hono";
import {
  approvalResolveSchema,
  approvalStatusSchema,
  channelSchema,
  chatSearchQuerySchema,
  chatSendSchema,
} from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

const historyQuerySchema = z.strictObject({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  channel: channelSchema.optional(),
});

const searchQuerySchema = chatSearchQuerySchema.strict().extend({
  channel: channelSchema.optional(),
});

const approvalsQuerySchema = z.object({
  status: approvalStatusSchema.optional(),
});

export const chatRoutes = new Hono<AppEnv>();

chatRoutes.get("/api/chat/history", async (c) => {
  const query = readQuery(c, historyQuerySchema);
  return c.json(await getHub(c.env).getChatHistory(query));
});

chatRoutes.post("/api/chat/send", async (c) => {
  const body = await readJson(c, chatSendSchema);
  return c.json(await getHub(c.env).sendChat(body), 202);
});

chatRoutes.get("/api/chat/search", async (c) => {
  const query = readQuery(c, searchQuerySchema);
  return c.json(await getHub(c.env).searchChat(query.q, query.limit ?? 20, query.channel ?? "web"));
});

chatRoutes.get("/api/approvals", async (c) => {
  const query = readQuery(c, approvalsQuerySchema);
  return c.json({ items: await getHub(c.env).listApprovals(query.status) });
});

chatRoutes.get("/api/approvals/:approvalId", async (c) => {
  return c.json({ approval: await getHub(c.env).getApproval(c.req.param("approvalId")) });
});

chatRoutes.post("/api/approvals/:approvalId/resolve", async (c) => {
  const body = await readJson(c, approvalResolveSchema.strict());
  return c.json(await getHub(c.env).resolveApproval(c.req.param("approvalId"), body), 202);
});
