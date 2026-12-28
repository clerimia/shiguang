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
import { rpcFailureResponse } from "./rpc-result";

export const dailyRoutes = new Hono<AppEnv>();

const parseDateParam = (raw: string): string => {
  const parsed = dateKeySchema.safeParse(raw);
  if (!parsed.success) throw badRequest("日期格式应为 YYYY-MM-DD");
  return parsed.data;
};

dailyRoutes.get("/api/briefings", async (c) => c.json(await getHub(c.env).listBriefings()));

dailyRoutes.put("/api/briefings/preference", async (c) => {
  const body = await readJson(c, briefingPreferenceUpdateSchema);
  return c.json(
    await getHub(c.env).updateBriefingPreference(body.preference, body.period ?? "morning"),
  );
});

dailyRoutes.post("/api/briefings/generate", async (c) => {
  const raw = await c.req.text();
  const body = raw.trim() ? briefingGenerateRequestSchema.parse(JSON.parse(raw)) : {};
  const result = await getHub(c.env).generateBriefing(body.date, body.period ?? "morning");
  if (!result.ok) return rpcFailureResponse(result);
  return c.json(result.data, 201);
});

dailyRoutes.get("/api/diaries", async (c) => c.json(await getHub(c.env).listDiaries()));

dailyRoutes.post("/api/diaries/generate", async (c) => {
  const raw = await c.req.text();
  const body = raw.trim() ? diaryGenerateRequestSchema.parse(JSON.parse(raw)) : {};
  const result = await getHub(c.env).generateDiary(body.date);
  if (!result.ok) return rpcFailureResponse(result);
  return c.json(result.data, 201);
});

dailyRoutes.get("/api/diaries/:date", async (c) => {
  const diary = await getHub(c.env).readDiary(parseDateParam(c.req.param("date")));
  if (!diary) throw notFound("日记不存在");
  return c.json(diary);
});

dailyRoutes.put("/api/diaries/:date", async (c) => {
  const body = await readJson(c, diaryUpdateSchema);
  const diary = await getHub(c.env).saveDiary(parseDateParam(c.req.param("date")), body);
  if (!diary) throw notFound("日记不存在");
  return c.json(diary);
});
