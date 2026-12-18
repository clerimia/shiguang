import {
  briefingGenerateRequestSchema,
  briefingPreferenceUpdateSchema,
  dateKeySchema,
  diaryGenerateRequestSchema,
  diaryUpdateSchema,
} from "@shiguang/shared";
import { Hono } from "hono";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

export const dailyRoutes = new Hono<AppEnv>();

const parseDateParam = (raw: string): string => {
  const parsed = dateKeySchema.safeParse(raw);
  if (!parsed.success) throw badRequest("日期格式应为 YYYY-MM-DD");
  return parsed.data;
};

dailyRoutes.get("/api/briefings", async (c) => {
  const result = await getHub(c.env, c.var.targetHubId).listBriefings();
  return c.json(result);
});

dailyRoutes.put("/api/briefings/preference", async (c) => {
  const body = await readJson(c, briefingPreferenceUpdateSchema);
  const result = await getHub(c.env, c.var.targetHubId).updateBriefingPreference(body.preference);
  return c.json(result);
});

dailyRoutes.post("/api/briefings/generate", async (c) => {
  const raw = await c.req.text();
  const body = raw.trim() ? briefingGenerateRequestSchema.parse(JSON.parse(raw)) : {};
  const result = await getHub(c.env, c.var.targetHubId).generateBriefing(body.date);
  return c.json(result, 201);
});

dailyRoutes.get("/api/diaries", async (c) => {
  const result = await getHub(c.env, c.var.targetHubId).listDiaries();
  return c.json(result);
});

dailyRoutes.post("/api/diaries/generate", async (c) => {
  const raw = await c.req.text();
  const body = raw.trim() ? diaryGenerateRequestSchema.parse(JSON.parse(raw)) : {};
  const result = await getHub(c.env, c.var.targetHubId).generateDiary(body.date);
  return c.json(result, 201);
});

dailyRoutes.get("/api/diaries/:date", async (c) => {
  const date = parseDateParam(c.req.param("date"));
  const diary = await getHub(c.env, c.var.targetHubId).readDiary(date);
  if (!diary) throw notFound("日记不存在");
  return c.json(diary);
});

dailyRoutes.put("/api/diaries/:date", async (c) => {
  const date = parseDateParam(c.req.param("date"));
  const body = await readJson(c, diaryUpdateSchema);
  const diary = await getHub(c.env, c.var.targetHubId).saveDiary(date, body);
  if (!diary) throw notFound("日记不存在");
  return c.json(diary);
});
