import { Hono } from "hono";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import type { AppEnv } from "../types";
import { readQuery } from "../validate";

const overviewQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const inspectorRoutes = new Hono<AppEnv>();

inspectorRoutes.get("/api/inspector/overview", async (c) => {
  const { limit } = readQuery(c, overviewQuerySchema);
  const overview = await getHub(c.env, c.var.targetHubId).inspectorOverview(limit);
  return c.json(overview);
});

inspectorRoutes.post("/api/inspector/dreaming/trigger", async (c) => {
  const result = await getHub(c.env, c.var.targetHubId).triggerDreaming();
  return c.json(result, 202);
});
