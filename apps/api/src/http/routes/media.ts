import { Hono } from "hono";
import { badRequest, notFound } from "../../lib/errors";
import type { AppEnv } from "../types";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const KEY_PATTERN = /^media\/[A-Za-z0-9._-]+$/;

export const mediaRoutes = new Hono<AppEnv>();

mediaRoutes.post("/api/media/upload", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw badRequest("缺少 file 字段");
  if (file.size === 0) throw badRequest("文件为空");
  if (file.size > MAX_UPLOAD_BYTES) throw badRequest("图片不能超过 10MB");
  const extension = ALLOWED_TYPES[file.type];
  if (!extension) throw badRequest("仅支持 PNG / JPEG / WebP / GIF");
  const key = `media/${crypto.randomUUID()}.${extension}`;
  await c.env.MEDIA.put(key, file.stream(), {
    httpMetadata: { contentType: file.type },
  });
  return c.json({ r2_key: key, url: `/api/media/${key}`, width: null, height: null }, 201);
});

mediaRoutes.get("/api/media/:key{.+}", async (c) => {
  const key = c.req.param("key");
  if (!KEY_PATTERN.test(key)) throw badRequest("媒体 key 不合法");
  const object = await c.env.MEDIA.get(key);
  if (!object) throw notFound("图片不存在");
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "private, max-age=31536000, immutable");
  return new Response(object.body, { headers });
});
