import { Hono } from "hono";
import { getHub } from "../durable/user-hub";
import { errorResponse } from "../lib/errors";
import { requireAuth, securityHeaders } from "./middleware";
import { artifactRoutes } from "./routes/artifacts";
import { authRoutes } from "./routes/auth";
import { channelRoutes } from "./routes/channels";
import { chatRoutes } from "./routes/chat";
import { dailyRoutes } from "./routes/daily";
import { inspectorRoutes } from "./routes/inspector";
import { machineRoutes } from "./routes/machine";
import { mediaRoutes } from "./routes/media";
import { memoryRoutes } from "./routes/memories";
import { pushRoutes } from "./routes/push";
import { settingsRoutes } from "./routes/settings";
import { publicShareNotFound, shareRoutes } from "./routes/share";
import { momentRoutes } from "./routes/moments";
import { taskRoutes } from "./routes/tasks";
import type { AppEnv } from "./types";

export const app = new Hono<AppEnv>();

app.use("*", securityHeaders);
app.use("/api/*", requireAuth);
app.use("/ws", requireAuth);

app.route("/", authRoutes);
app.route("/", momentRoutes);
app.route("/", artifactRoutes);
app.route("/", dailyRoutes);
app.route("/", chatRoutes);
app.route("/", taskRoutes);
app.route("/", memoryRoutes);
app.route("/", channelRoutes);
app.route("/", machineRoutes);
app.route("/", pushRoutes);
app.route("/", settingsRoutes);
app.route("/", inspectorRoutes);
app.route("/", mediaRoutes);
app.route("/", shareRoutes);

app.get("/ws", async (c) => {
  const hub = getHub(c.env);
  const request = new Request(c.req.raw);
  request.headers.set("X-Hub-Session", JSON.stringify(c.var.session));
  return hub.fetch(request);
});

app.notFound((c) => {
  if (c.req.path === "/share" || c.req.path.startsWith("/share/")) {
    return publicShareNotFound();
  }
  return c.json({ error: { code: "NOT_FOUND", message: `接口不存在：${c.req.path}` } }, 404);
});

app.onError((error, _c) => errorResponse(error));
