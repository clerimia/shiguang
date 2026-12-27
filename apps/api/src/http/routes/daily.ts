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

dailyRoutes.get("/api/briefings", async (c) => c.json(await getHub(c.env).listBriefings()));

dailyRoutes.put("/api/briefings/preference", async (c) => {
  const body = await readJson(c, briefingPreferenceUpdateSchema);
  return c.json(
    await getHub(c.env).updateBriefingPreference(body.preference, body.period ?? "morning"),
  );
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

dailyRoutes.post("/api/briefings/generate", async (c) => {
  const raw = await c.req.text();
  const body = raw.trim() ? briefingGenerateRequestSchema.parse(JSON.parse(raw)) : {};
  const hub = getHub(c.env);
  try {
    return c.json(await hub.generateBriefing(body.date, body.period ?? "morning"), 201);
  } catch (err) {
    const res = await maybeModelUnavailable(err, hub);
    if (res) return res;
    throw err;
  }
});

dailyRoutes.get("/api/diaries", async (c) => c.json(await getHub(c.env).listDiaries()));

dailyRoutes.post("/api/diaries/generate", async (c) => {
  const raw = await c.req.text();
  const body = raw.trim() ? diaryGenerateRequestSchema.parse(JSON.parse(raw)) : {};
  const hub = getHub(c.env);
  try {
    return c.json(await hub.generateDiary(body.date), 201);
  } catch (err) {
    const res = await maybeModelUnavailable(err, hub);
    if (res) return res;
    throw err;
  }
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
