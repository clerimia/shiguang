import { Hono } from "hono";
import {
  createTaskSchema,
  routineCreateSchema,
  routineUpdateSchema,
  taskReplySchema,
  taskStatusSchema,
} from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import { isValidCron } from "../../lib/cron";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

const taskListQuerySchema = z.object({
  status: taskStatusSchema.optional(),
});

export const taskRoutes = new Hono<AppEnv>();

taskRoutes.get("/api/tasks", async (c) => {
  const query = readQuery(c, taskListQuerySchema);
  const tasks = await getHub(c.env).listTaskItems(query.status);
  return c.json({ tasks });
});

taskRoutes.post("/api/tasks", async (c) => {
  const body = await readJson(c, createTaskSchema);
  const task = await getHub(c.env).createTask(body);
  return c.json(task, 201);
});

taskRoutes.get("/api/tasks/:id", async (c) => {
  const detail = await getHub(c.env).taskDetail(c.req.param("id"));
  if (!detail) throw notFound("任务不存在");
  return c.json(detail);
});

taskRoutes.post("/api/tasks/:id/reply", async (c) => {
  const body = await readJson(c, taskReplySchema);
  const accepted = await getHub(c.env).replyToTask(c.req.param("id"), body);
  return c.json(accepted, 202);
});

taskRoutes.post("/api/tasks/:id/cancel", async (c) => {
  const ok = await getHub(c.env).cancelTask(c.req.param("id"));
  return c.json({ ok, status: ok ? "cancelled" : "unchanged" });
});

taskRoutes.get("/api/routines", async (c) => {
  const routines = await getHub(c.env).listRoutineItems();
  return c.json({ routines });
});

taskRoutes.post("/api/routines", async (c) => {
  const body = await readJson(c, routineCreateSchema);
  if (!isValidCron(body.cron_expr)) throw badRequest("cron 表达式无效");
  const routine = await getHub(c.env).createRoutineItem(body);
  return c.json({ routine }, 201);
});

taskRoutes.patch("/api/routines/:id", async (c) => {
  const body = await readJson(c, routineUpdateSchema);
  if (body.cron_expr !== undefined && !isValidCron(body.cron_expr)) {
    throw badRequest("cron 表达式无效");
  }
  const routine = await getHub(c.env).updateRoutineItem(c.req.param("id"), body);
  if (!routine) throw notFound("定时任务不存在");
  return c.json({ routine });
});

taskRoutes.delete("/api/routines/:id", async (c) => {
  const ok = await getHub(c.env).deleteRoutineItem(c.req.param("id"));
  return c.json({ ok });
});
