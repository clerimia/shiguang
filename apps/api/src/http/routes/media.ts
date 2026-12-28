import { Hono } from "hono";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import { isAvatarOwnedBy } from "../../services/avatar";
import {
  IMPORT_KEY_PATTERN,
  isInlineMomentMediaKey,
  r2MediaStore,
  MOMENT_MEDIA_KEY_PATTERN,
} from "../../services/media";
import type { AppEnv } from "../types";

export const mediaRoutes = new Hono<AppEnv>();

mediaRoutes.get("/api/media/:key{.+}", async (c) => {
  const key = c.req.param("key");
  const isAvatar = isAvatarOwnedBy(key, c.var.session.sub);
  const isImport = IMPORT_KEY_PATTERN.test(key);
  const isMomentMedia = MOMENT_MEDIA_KEY_PATTERN.test(key);
  const isMomentInline = isMomentMedia && isInlineMomentMediaKey(key);
  const isMomentFile = isMomentMedia && !isMomentInline;
  if (!isAvatar && !isImport && !isMomentMedia) throw badRequest("媒体 key 不合法");
  if (isMomentMedia && !(await getHub(c.env).isMomentMediaAccessible(key))) {
    throw notFound("文件不存在");
  }
  const object = await r2MediaStore(c.env.MEDIA).get(key);
  if (!object) throw notFound("文件不存在");
  return new Response(object.body, {
    headers: {
      "content-type": isAvatar ? "image/png" : object.contentType,
      etag: object.etag,
      ...(isImport || isMomentFile
        ? {
            "content-disposition": "attachment",
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store",
          }
        : isMomentInline || isAvatar
          ? {
              "x-content-type-options": "nosniff",
              "cache-control": "private, max-age=3600",
            }
          : {}),
    },
  });
});
