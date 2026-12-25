import { Hono } from "hono";
import {
  createStreamEntrySchema,
  streamListQuerySchema,
  updateStreamEntrySchema,
} from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import { r2MediaStore } from "../../services/media";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

export const streamRoutes = new Hono<AppEnv>();

streamRoutes.get("/api/stream", async (c) => {
  const query = readQuery(c, streamListQuerySchema);
  return c.json(await getHub(c.env).listStream(query));
});

streamRoutes.post("/api/stream", async (c) => {
  const body = await readJson(c, createStreamEntrySchema);
  const entry = await getHub(c.env).createStream(body);
  return c.json(entry, 201);
});

streamRoutes.post("/api/stream/media", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw badRequest("缺少 file 字段");
  if (file.size === 0) throw badRequest("文件为空");
  if (file.size > MAX_UPLOAD_BYTES) throw badRequest("图片不能超过 10MB");
  const extension = ALLOWED_TYPES.get(file.type);
  if (!extension) throw badRequest("仅支持 PNG / JPEG / WebP / GIF");
  const key = `media/owner/${crypto.randomUUID()}.${extension}`;
  await r2MediaStore(c.env.MEDIA).put(key, file.stream(), file.type);
  return c.json({ r2_key: key, url: `/api/media/${key}`, width: null, height: null }, 201);
});

streamRoutes.get("/api/stream/:rootId", async (c) => {
  const thread = await getHub(c.env).getStreamThread(c.req.param("rootId"));
  if (!thread) throw notFound("记录不存在");
  return c.json(thread);
});

streamRoutes.post("/api/stream/:rootId/replies", async (c) => {
  const body = await readJson(c, createStreamEntrySchema);
  const reply = await getHub(c.env).createStreamReply(c.req.param("rootId"), body);
  return c.json(reply, 201);
});

streamRoutes.patch("/api/stream/:id", async (c) => {
  const body = await readJson(c, updateStreamEntrySchema);
  const entry = await getHub(c.env).updateStream(c.req.param("id"), body);
  return c.json(entry);
});

streamRoutes.delete("/api/stream/:id", async (c) => {
  const ok = await getHub(c.env).deleteStream(c.req.param("id"));
  return c.json({ ok });
});
