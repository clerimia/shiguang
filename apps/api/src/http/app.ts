import { Hono } from "hono";
import { getHub } from "../durable/user-hub";
import { errorResponse } from "../lib/errors";
import { requireAuth, securityHeaders } from "./middleware";
import { authRoutes } from "./routes/auth";
import { chatRoutes } from "./routes/chat";
import { corridorRoutes } from "./routes/corridor";
import { dailyRoutes } from "./routes/daily";
import { householdRoutes } from "./routes/household";
import { inspectorRoutes } from "./routes/inspector";
import { mediaRoutes } from "./routes/media";
import { memoryRoutes } from "./routes/memories";
import { pushRoutes } from "./routes/push";
import { settingsRoutes } from "./routes/settings";
import { taskRoutes } from "./routes/tasks";
import type { AppEnv } from "./types";

export const app = new Hono<AppEnv>();

app.use("*", securityHeaders);
app.use("/api/*", requireAuth);
app.use("/ws", requireAuth);

app.route("/", authRoutes);
app.route("/", householdRoutes);
app.route("/", corridorRoutes);
app.route("/", dailyRoutes);
app.route("/", chatRoutes);
app.route("/", taskRoutes);
app.route("/", memoryRoutes);
app.route("/", pushRoutes);
app.route("/", settingsRoutes);
app.route("/", inspectorRoutes);
app.route("/", mediaRoutes);

app.get("/ws", async (c) => {
  const hub = getHub(c.env, c.var.targetHubId);
  const request = new Request(c.req.raw);
  request.headers.set(
    "X-Hub-Session",
    JSON.stringify({
      ...c.var.session,
      careId: c.var.care ? c.var.targetHubId : undefined,
    }),
  );
  return hub.fetch(request);
});

app.notFound((c) =>
  c.json({ error: { code: "NOT_FOUND", message: `接口不存在：${c.req.path}` } }, 404),
);

app.onError((error, _c) => errorResponse(error));
