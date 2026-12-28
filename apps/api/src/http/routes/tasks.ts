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
import { rpcFailureResponse } from "./rpc-result";

export const taskRoutes = new Hono<AppEnv>();

taskRoutes.get("/api/tasks", async (c) => {
  const query = readQuery(c, taskListQuerySchema);
  const tasks = await getHub(c.env).listTaskItems(query);
  return c.json({ tasks });
});

taskRoutes.post("/api/tasks", async (c) => {
  const body = await readJson(c, createTaskSchema);
  if (body.kind === "routine" && body.crons?.some((expr) => !isValidCron(expr))) {
    throw badRequest("cron 表达式无效");
  }
  const result = await getHub(c.env).createTask(body);
  if (!result.ok) return rpcFailureResponse(result);
  return c.json(result.data, 201);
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
  const result = await getHub(c.env).replyToTask(c.req.param("id"), body);
  if (!result.ok) return rpcFailureResponse(result);
  return c.json(result.data, 202);
});

taskRoutes.post("/api/tasks/:id/cancel", async (c) => {
  const ok = await getHub(c.env).cancelTask(c.req.param("id"));
  return c.json({ ok, status: ok ? "cancelled" : "unchanged" });
});

taskRoutes.post("/api/tasks/:id/run", async (c) => {
  const result = await getHub(c.env).runTaskNow(c.req.param("id"));
  if (!result.ok) return rpcFailureResponse(result);
  return c.json({ run: result.data }, 202);
});

taskRoutes.get("/api/profile", async (c) => c.json(await getHub(c.env).readProfileSettings()));

taskRoutes.put("/api/profile", async (c) => {
  const body = await readJson(c, profileSettingsSchema);
  return c.json(await getHub(c.env).saveProfileSettings(body));
});
