import { Hono } from "hono";
import { badRequest, forbidden, notFound } from "../../lib/errors";
import { assertMemberImage, IMPORT_KEY_PATTERN, r2MediaStore } from "../../services/media";
import type { AppEnv } from "../types";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

export const mediaRoutes = new Hono<AppEnv>();

mediaRoutes.post("/api/media/upload", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw badRequest("缺少 file 字段");
  if (file.size === 0) throw badRequest("文件为空");
  if (file.size > MAX_UPLOAD_BYTES) throw badRequest("图片不能超过 10MB");
  const extension = ALLOWED_TYPES.get(file.type);
  if (!extension) throw badRequest("仅支持 PNG / JPEG / WebP / GIF");
  const key = `media/${c.var.targetHubId}/${crypto.randomUUID()}.${extension}`;
  await r2MediaStore(c.env.MEDIA).put(key, file.stream(), file.type);
  return c.json({ r2_key: key, url: `/api/media/${key}`, width: null, height: null }, 201);
});

mediaRoutes.get("/api/media/:key{.+}", async (c) => {
  const key = c.req.param("key");
  const imported = IMPORT_KEY_PATTERN.exec(key);
  if (imported) {
    if (imported[1] !== c.var.targetHubId) throw forbidden();
  } else assertMemberImage(key, c.var.targetHubId);
  const object = await r2MediaStore(c.env.MEDIA).get(key);
  if (!object) throw notFound("图片不存在");
  return new Response(object.body, {
    headers: {
      "content-type": object.contentType,
      etag: object.etag,
      ...(imported
        ? {
            "content-disposition": "attachment",
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store",
          }
        : {}),
    },
  });
});
