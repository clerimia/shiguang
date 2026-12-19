import {
  notificationPreferencesSchema,
  pushSubscribeSchema,
  pushUnsubscribeSchema,
  type PushConfig,
} from "@shiguang/shared";
import { Hono } from "hono";
import { getHub } from "../../durable/user-hub";
import { vapidConfig } from "../../services/push";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

export const pushRoutes = new Hono<AppEnv>();

pushRoutes.get("/api/push/config", async (c) => {
  const config = vapidConfig(c.env);
  const settings = await getHub(c.env, c.var.targetHubId).pushSettings();
  return c.json({
    vapid_configured: Boolean(config),
    vapid_public_key: config?.publicKey ?? null,
    ...settings,
  } satisfies PushConfig);
});

pushRoutes.put("/api/push/preferences", async (c) => {
  const preferences = await readJson(c, notificationPreferencesSchema);
  return c.json(await getHub(c.env, c.var.targetHubId).updateNotificationPreferences(preferences));
});

pushRoutes.post("/api/push/subscribe", async (c) => {
  const body = await readJson(c, pushSubscribeSchema);
  const hub = getHub(c.env, c.var.targetHubId);
  return c.json(await hub.subscribePush(body, c.req.header("user-agent") ?? ""));
});

pushRoutes.delete("/api/push/subscribe", async (c) => {
  const { endpoint } = await readJson(c, pushUnsubscribeSchema);
  return c.json(await getHub(c.env, c.var.targetHubId).unsubscribePush(endpoint));
});
