import { Hono } from "hono";
import { modelProbeResponseSchema } from "@shiguang/shared";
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
  return c.json(await getHub(c.env).inspectorOverview(limit));
});

inspectorRoutes.post("/api/inspector/dreaming/trigger", async (c) => {
  return c.json(await getHub(c.env).triggerDreaming(), 202);
});

inspectorRoutes.post("/api/inspector/model/probe", async (c) => {
  return c.json(modelProbeResponseSchema.parse(await getHub(c.env).probeModel()));
});

inspectorRoutes.post("/api/model/probe", async (c) => {
  return c.json(modelProbeResponseSchema.parse(await getHub(c.env).probeModel()));
});
