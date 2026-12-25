import { Hono } from "hono";
import { badRequest, notFound } from "../../lib/errors";
import {
  ARTIFACT_KEY_PATTERN,
  assertOwnerImage,
  IMPORT_KEY_PATTERN,
  isInlineStreamMediaKey,
  r2MediaStore,
  STREAM_MEDIA_KEY_PATTERN,
} from "../../services/media";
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
  const key = `media/owner/${crypto.randomUUID()}.${extension}`;
  await r2MediaStore(c.env.MEDIA).put(key, file.stream(), file.type);
  return c.json({ r2_key: key, url: `/api/media/${key}`, width: null, height: null }, 201);
});

mediaRoutes.get("/api/media/:key{.+}", async (c) => {
  const key = c.req.param("key");
  const isImport = IMPORT_KEY_PATTERN.test(key);
  const isArtifact = ARTIFACT_KEY_PATTERN.test(key);
  const isStreamMedia = STREAM_MEDIA_KEY_PATTERN.test(key);
  const isStreamInline = isStreamMedia && isInlineStreamMediaKey(key);
  const isStreamFile = isStreamMedia && !isStreamInline;
  if (!isImport && !isArtifact && !isStreamMedia) assertOwnerImage(key);
  const object = await r2MediaStore(c.env.MEDIA).get(key);
  if (!object) throw notFound("文件不存在");
  return new Response(object.body, {
    headers: {
      "content-type": object.contentType,
      etag: object.etag,
      ...(isImport || isArtifact || isStreamFile
        ? {
            "content-disposition": "attachment",
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store",
          }
        : isStreamInline
          ? {
              "x-content-type-options": "nosniff",
              "cache-control": "private, max-age=3600",
            }
          : {}),
    },
  });
});
