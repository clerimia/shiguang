import { Hono } from "hono";
import {
  connectorsConfigSchema,
  connectorsConfigUpdateSchema,
  connectorTestSchema,
  modelConfigSchema,
  modelConfigUpdateSchema,
  settingsUsageSchema,
} from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { forbidden } from "../../lib/errors";
import { runtimeConnectors, runtimeModel } from "../../services/runtime-config";
import { testConnector, testModel } from "../../services/connection-test";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

export const settingsRoutes = new Hono<AppEnv>().basePath("/api/settings");

settingsRoutes.get("/usage", async (c) => {
  const result = await getHub(c.env, c.var.targetHubId).settingsUsage();
  return c.json(settingsUsageSchema.parse(result));
});

settingsRoutes.use("*", async (c, next) => {
  if (c.var.caller.role !== "admin" || c.var.care) throw forbidden();
  return next();
});

settingsRoutes.get("/model", async (c) => {
  const { view } = await runtimeModel(c.env);
  return c.json(modelConfigSchema.parse(view));
});
settingsRoutes.put("/model", async (c) => {
  const input = await readJson(c, modelConfigUpdateSchema);
  const { view } = await runtimeModel(c.env, input, true);
  return c.json(modelConfigSchema.parse(view));
});
settingsRoutes.post("/model/test", async (c) => {
  const input = c.req.raw.body ? await readJson(c, modelConfigUpdateSchema) : {};
  return c.json(await testModel(c.env, input));
});

settingsRoutes.get("/connectors", async (c) => {
  const { view } = await runtimeConnectors(c.env);
  return c.json(connectorsConfigSchema.parse(view));
});
settingsRoutes.put("/connectors", async (c) => {
  const input = await readJson(c, connectorsConfigUpdateSchema);
  const { view } = await runtimeConnectors(c.env, input, true);
  return c.json(connectorsConfigSchema.parse(view));
});
settingsRoutes.post("/connectors/test", async (c) => {
  return c.json(await testConnector(c.env, await readJson(c, connectorTestSchema)));
});
