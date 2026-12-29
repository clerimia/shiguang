import { isEnvMaintenanceMode, isEnvRecoveryMode } from "../durable/recovery-mode";
import { Hono, type MiddlewareHandler } from "hono";
import { getHub } from "../durable/user-hub";
import { ApiError, errorResponse } from "../lib/errors";
import {
  createLogger,
  redactPath,
  resolveAppVersion,
  resolveCorrelationId,
  type ErrorCategory,
} from "../lib/logger";
import { requireAuth, securityHeaders } from "./middleware";
import { artifactRoutes } from "./routes/artifacts";
import { authRoutes } from "./routes/auth";
import { channelRoutes } from "./routes/channels";
import { chatRoutes } from "./routes/chat";
import { dailyRoutes } from "./routes/daily";
import { healthRoutes } from "./routes/health";
import { inspectorRoutes } from "./routes/inspector";
import { machineRoutes } from "./routes/machine";
import { mediaRoutes } from "./routes/media";
import { memoryRoutes } from "./routes/memories";
import { momentRoutes } from "./routes/moments";
import { pushRoutes } from "./routes/push";
import { settingsRoutes } from "./routes/settings";
import { publicShareNotFound, shareRoutes } from "./routes/share";
import { taskRoutes } from "./routes/tasks";
import type { AppEnv } from "./types";

export const app = new Hono<AppEnv>();

const statusCategory = (status: number): ErrorCategory => {
  if (status < 400) return "none";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limit";
  if (status < 500) return "validation";
  return "internal";
};

const requestObservability: MiddlewareHandler<AppEnv> = async (c, next) => {
  const correlationId = resolveCorrelationId(c.req.raw.headers);
  const startMs = Date.now();
  const version = resolveAppVersion(c.env as unknown as Parameters<typeof resolveAppVersion>[0]);
  const logger = createLogger({ correlationId, version });
  c.set("correlationId", correlationId);
  c.set("requestStartMs", startMs);
  c.set("logger", logger);

  await next();

  const durationMs = Math.max(0, Date.now() - startMs);
  if (c.res.status !== 101) {
    c.header("X-Correlation-Id", correlationId);
  }
  if (!c.error) {
    const status = c.res.status;
    logger.log(status >= 500 ? "error" : status >= 400 ? "warn" : "info", "http.request", {
      durationMs,
      errorCategory: statusCategory(status),
      status,
      method: c.req.method,
      path: redactPath(c.req.path),
    });
  }
};

app.use("*", requestObservability);
app.use("*", securityHeaders);
app.use("/api/*", requireAuth);
app.use("/api/*", async (c, next) => {
  const { path, method } = c.req;
  const isMachineWsPath =
    path === "/api/machine/ws" ||
    /^\/api\/settings\/capabilities\/machines\/[a-zA-Z0-9_-]+\/view$/.test(path);
  if (
    path === "/api/auth/login" ||
    (method === "POST" &&
      ["freeze", "reconcile", "unfreeze"].some(
        (action) => path === `/api/settings/security/recovery/${action}`,
      )) ||
    ((method === "GET" || method === "HEAD") && !isMachineWsPath)
  ) {
    return next();
  }
  if (isEnvRecoveryMode(c.env) || isEnvMaintenanceMode(c.env)) {
    return c.json({ error: { code: "RECOVERY_MODE", message: "系统处于维护或恢复冻结状态" } }, 503);
  }
  const hub = getHub(c.env);
  if (method === "POST" && path === "/api/memories/import") {
    try {
      // Capture the operating epoch before parsing the multipart body or uploading to R2
      // so a request spanning a full freeze -> restore -> unfreeze cycle cannot resume later.
      c.set("operatingEpoch", await hub.captureOperatingEpoch());
    } catch (error) {
      if (error instanceof ApiError && error.code === "RECOVERY_MODE") {
        return c.json(
          { error: { code: "RECOVERY_MODE", message: "系统处于维护或恢复冻结状态" } },
          503,
        );
      }
      throw error;
    }
    return next();
  }
  if ((await hub.getRecoveryStatus()).frozen) {
    return c.json({ error: { code: "RECOVERY_MODE", message: "系统处于维护或恢复冻结状态" } }, 503);
  }
  return next();
});
app.use("/ws", requireAuth);

app.route("/", healthRoutes);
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
  request.headers.set("X-Correlation-Id", c.var.correlationId);
  return hub.fetch(request);
});

app.notFound((c) => {
  if (c.req.path === "/share" || c.req.path.startsWith("/share/")) {
    return publicShareNotFound();
  }
  const correlationId = c.get("correlationId");
  return c.json(
    {
      error: {
        code: "NOT_FOUND",
        message: `接口不存在：${redactPath(c.req.path)}`,
        ...(correlationId ? { correlation_id: correlationId } : {}),
      },
    },
    404,
  );
});

app.onError((error, c) =>
  errorResponse(error, {
    correlationId: c.get("correlationId"),
    version: resolveAppVersion(c.env as unknown as Parameters<typeof resolveAppVersion>[0]),
    durationMs: Math.max(0, Date.now() - (c.get("requestStartMs") ?? Date.now())),
    method: c.req.method,
    path: c.req.path,
    logger: c.get("logger"),
  }),
);
