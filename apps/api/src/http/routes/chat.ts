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

const historyQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  channel: channelSchema.optional(),
});

const searchQuerySchema = chatSearchQuerySchema.extend({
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

const maybeModelUnavailable = async (
  err: unknown,
  hub: ReturnType<typeof getHub>,
): Promise<Response | null> => {
  if (!err || typeof err !== "object") return null;
  const candidate = err as {
    code?: unknown;
    message?: unknown;
    reason?: unknown;
    retry_after?: unknown;
  };
  if (candidate.code !== "MODEL_UNAVAILABLE") return null;
  let reason = typeof candidate.reason === "string" ? candidate.reason : undefined;
  let retryAfter =
    typeof candidate.retry_after === "number" && Number.isFinite(candidate.retry_after)
      ? candidate.retry_after
      : undefined;
  if (!reason) {
    const cfg = await hub.getModelConfig().catch(() => null);
    reason = cfg?.reason;
    if (retryAfter === undefined) retryAfter = cfg?.retry_after;
  }
  return Response.json(
    {
      error: {
        code: "MODEL_UNAVAILABLE",
        message: typeof candidate.message === "string" ? candidate.message : "模型暂不可用",
        ...(reason !== undefined ? { reason } : {}),
        ...(retryAfter !== undefined ? { retry_after: retryAfter } : {}),
      },
    },
    { status: 503 },
  );
};

chatRoutes.post("/api/chat/send", async (c) => {
  const body = await readJson(c, chatSendSchema);
  const hub = getHub(c.env);
  try {
    return c.json(await hub.sendChat(body), 202);
  } catch (err) {
    const res = await maybeModelUnavailable(err, hub);
    if (res) return res;
    throw err;
  }
});

chatRoutes.get("/api/chat/search", async (c) => {
  const query = readQuery(c, searchQuerySchema);
  return c.json(await getHub(c.env).searchChat(query.q, query.limit ?? 20, query.channel ?? "web"));
});

chatRoutes.get("/api/approvals", async (c) => {
  const query = readQuery(c, approvalsQuerySchema);
  return c.json({ items: await getHub(c.env).listApprovals(query.status) });
});

chatRoutes.post("/api/approvals/:approvalId/resolve", async (c) => {
  const body = await readJson(c, approvalResolveSchema);
  return c.json(await getHub(c.env).resolveApproval(c.req.param("approvalId"), body), 202);
});
