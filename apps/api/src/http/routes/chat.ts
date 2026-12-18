import { Hono } from "hono";
import { approvalResolveSchema, chatSendSchema } from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

const historyQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const chatRoutes = new Hono<AppEnv>();

chatRoutes.get("/api/chat/history", async (c) => {
  const query = readQuery(c, historyQuerySchema);
  const history = await getHub(c.env, c.var.targetHubId).getChatHistory(query);
  return c.json(history);
});

chatRoutes.post("/api/chat/send", async (c) => {
  const body = await readJson(c, chatSendSchema);
  const accepted = await getHub(c.env, c.var.targetHubId).sendChat(body);
  return c.json(accepted, 202);
});

chatRoutes.post("/api/approvals/:approvalId/resolve", async (c) => {
  const body = await readJson(c, approvalResolveSchema);
  const result = await getHub(c.env, c.var.targetHubId).resolveApproval(
    c.req.param("approvalId"),
    body,
  );
  return c.json(result, 202);
});
