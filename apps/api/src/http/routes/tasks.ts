import { Hono } from "hono";
import {
  createTaskSchema,
  profileSettingsSchema,
  taskListQuerySchema,
  taskReplySchema,
  updateTaskSchema,
} from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { isValidCron } from "../../lib/cron";
import { badRequest, notFound } from "../../lib/errors";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const taskRoutes = new Hono<AppEnv>();

taskRoutes.get("/api/tasks", async (c) => {
  const query = readQuery(c, taskListQuerySchema);
  const tasks = await getHub(c.env).listTaskItems(query);
  return c.json({ tasks });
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

taskRoutes.post("/api/tasks", async (c) => {
  const body = await readJson(c, createTaskSchema);
  if (body.kind === "routine" && body.crons?.some((expr) => !isValidCron(expr))) {
    throw badRequest("cron 表达式无效");
  }
  const hub = getHub(c.env);
  try {
    const task = await hub.createTask(body);
    return c.json(task, 201);
  } catch (err) {
    const res = await maybeModelUnavailable(err, hub);
    if (res) return res;
    throw err;
  }
});

taskRoutes.get("/api/tasks/:id", async (c) => {
  const detail = await getHub(c.env).taskDetail(c.req.param("id"));
  if (!detail) throw notFound("任务不存在");
  return c.json(detail);
});

taskRoutes.patch("/api/tasks/:id", async (c) => {
  const body = await readJson(c, updateTaskSchema);
  if (body.crons?.some((expr) => !isValidCron(expr))) {
    throw badRequest("cron 表达式无效");
  }
  const task = await getHub(c.env).updateTask(c.req.param("id"), body);
  if (!task) throw notFound("任务不存在");
  return c.json(task);
});

taskRoutes.delete("/api/tasks/:id", async (c) => {
  const ok = await getHub(c.env).deleteTask(c.req.param("id"));
  return c.json({ ok });
});

taskRoutes.post("/api/tasks/:id/reply", async (c) => {
  const body = await readJson(c, taskReplySchema);
  const hub = getHub(c.env);
  try {
    return c.json(await hub.replyToTask(c.req.param("id"), body), 202);
  } catch (err) {
    const res = await maybeModelUnavailable(err, hub);
    if (res) return res;
    throw err;
  }
});

taskRoutes.post("/api/tasks/:id/cancel", async (c) => {
  const ok = await getHub(c.env).cancelTask(c.req.param("id"));
  return c.json({ ok, status: ok ? "cancelled" : "unchanged" });
});

taskRoutes.post("/api/tasks/:id/run", async (c) => {
  const hub = getHub(c.env);
  try {
    const run = await hub.runTaskNow(c.req.param("id"));
    return c.json({ run }, 202);
  } catch (err) {
    const res = await maybeModelUnavailable(err, hub);
    if (res) return res;
    throw err;
  }
});

taskRoutes.get("/api/profile", async (c) => c.json(await getHub(c.env).readProfileSettings()));

taskRoutes.put("/api/profile", async (c) => {
  const body = await readJson(c, profileSettingsSchema);
  return c.json(await getHub(c.env).saveProfileSettings(body));
});
