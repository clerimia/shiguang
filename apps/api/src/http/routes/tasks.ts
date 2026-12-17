import { Hono } from "hono";
import {
  createTaskSchema,
  profileSettingsSchema,
  routineCreateSchema,
  routineSetupReplySchema,
  routineSetupStartSchema,
  routineUpdateSchema,
  taskListQuerySchema,
  taskReplySchema,
} from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import { isValidCron } from "../../lib/cron";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const taskRoutes = new Hono<AppEnv>();

taskRoutes.get("/api/tasks", async (c) => {
  const query = readQuery(c, taskListQuerySchema);
  const tasks = await getHub(c.env, c.var.targetHubId).listTaskItems(query);
  return c.json({ tasks });
});

taskRoutes.post("/api/tasks", async (c) => {
  const body = await readJson(c, createTaskSchema);
  const task = await getHub(c.env, c.var.targetHubId).createTask(body);
  return c.json(task, 201);
});

taskRoutes.get("/api/tasks/:id", async (c) => {
  const detail = await getHub(c.env, c.var.targetHubId).taskDetail(c.req.param("id"), c.var.care);
  if (!detail) throw notFound("任务不存在");
  return c.json(detail);
});

taskRoutes.post("/api/tasks/:id/reply", async (c) => {
  const body = await readJson(c, taskReplySchema);
  const accepted = await getHub(c.env, c.var.targetHubId).replyToTask(c.req.param("id"), body);
  return c.json(accepted, 202);
});

taskRoutes.post("/api/tasks/:id/cancel", async (c) => {
  const ok = await getHub(c.env, c.var.targetHubId).cancelTask(c.req.param("id"));
  return c.json({ ok, status: ok ? "cancelled" : "unchanged" });
});

taskRoutes.get("/api/routines", async (c) => {
  const routines = await getHub(c.env, c.var.targetHubId).listRoutineItems();
  return c.json({ routines });
});

taskRoutes.get("/api/routines/:id", async (c) => {
  const detail = await getHub(c.env, c.var.targetHubId).routineDetail(c.req.param("id"));
  if (!detail) throw notFound("定时任务不存在");
  return c.json(detail);
});

taskRoutes.post("/api/routines", async (c) => {
  const body = await readJson(c, routineCreateSchema);
  if (!isValidCron(body.cron_expr)) throw badRequest("cron 表达式无效");
  const routine = await getHub(c.env, c.var.targetHubId).createRoutineItem(body);
  return c.json({ routine }, 201);
});

taskRoutes.patch("/api/routines/:id", async (c) => {
  const body = await readJson(c, routineUpdateSchema);
  if (body.cron_expr !== undefined && !isValidCron(body.cron_expr)) {
    throw badRequest("cron 表达式无效");
  }
  const routine = await getHub(c.env, c.var.targetHubId).updateRoutineItem(c.req.param("id"), body);
  if (!routine) throw notFound("定时任务不存在");
  return c.json({ routine });
});

taskRoutes.delete("/api/routines/:id", async (c) => {
  const ok = await getHub(c.env, c.var.targetHubId).deleteRoutineItem(c.req.param("id"));
  return c.json({ ok });
});

taskRoutes.post("/api/routine-setup", async (c) => {
  const body = await readJson(c, routineSetupStartSchema);
  const session = await getHub(c.env, c.var.targetHubId).startRoutineSetup(body.request);
  return c.json({ session }, 201);
});

taskRoutes.get("/api/routine-setup/:id", async (c) => {
  const detail = await getHub(c.env, c.var.targetHubId).routineSetupDetail(c.req.param("id"));
  if (!detail) throw notFound("会话不存在");
  return c.json(detail);
});

taskRoutes.post("/api/routine-setup/:id/reply", async (c) => {
  const body = await readJson(c, routineSetupReplySchema);
  const accepted = await getHub(c.env, c.var.targetHubId).replyRoutineSetup(
    c.req.param("id"),
    body.text,
  );
  return c.json(accepted, 202);
});

taskRoutes.get("/api/profile", async (c) => {
  const settings = await getHub(c.env, c.var.targetHubId).readProfileSettings();
  return c.json(settings);
});

taskRoutes.put("/api/profile", async (c) => {
  const body = await readJson(c, profileSettingsSchema);
  const settings = await getHub(c.env, c.var.targetHubId).saveProfileSettings(body);
  return c.json(settings);
});
