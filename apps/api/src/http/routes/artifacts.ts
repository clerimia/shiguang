import { Hono } from "hono";
import {
  artifactListQuerySchema,
  createArtifactShareSchema,
  publishArtifactInputSchema,
  updateArtifactShareSchema,
} from "@shiguang/shared";
import { isSafeBitmapArtifact, safeDownloadMime } from "../../durable/repos/artifacts";
import { getHub } from "../../durable/user-hub";
import { base64UrlEncode } from "../../lib/crypto";
import { badRequest, notFound } from "../../lib/errors";
import { sha256Hex } from "../../lib/secrets";
import { requireOwnerCookieSameOrigin } from "../middleware";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const artifactRoutes = new Hono<AppEnv>();

export const parseStrictVersion = (raw: string): number => {
  if (!/^[1-9]\d*$/.test(raw)) throw badRequest("版本号不合法");
  const version = Number(raw);
  if (!Number.isSafeInteger(version) || version < 1) throw badRequest("版本号不合法");
  return version;
};

export const buildSafeArtifactFilename = (
  title: string,
  fallbackId: string,
  version: number,
): string => {
  const cleaned = title
    .replace(/[^\p{L}\p{N}_.-]+/gu, "_")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .slice(0, 80);
  return `${cleaned || fallbackId}-v${version}`;
};

export const buildAttachmentDisposition = (filename: string): string => {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;\r\n]/g, "_") || "artifact";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
};

artifactRoutes.get("/api/artifacts", async (c) => {
  const query = readQuery(c, artifactListQuerySchema);
  return c.json(await getHub(c.env).listArtifacts(query));
});

artifactRoutes.post("/api/artifacts", async (c) => {
  const body = await readJson(c, publishArtifactInputSchema);
  const published = await getHub(c.env).publishArtifact(body);
  return c.json(published, published.isNew ? 201 : 200);
});

artifactRoutes.get("/api/artifacts/:id", async (c) => {
  const detail = await getHub(c.env).getArtifact(c.req.param("id"));
  if (!detail) throw notFound("产出物不存在");
  return c.json(detail);
});

artifactRoutes.delete("/api/artifacts/:id", async (c) => {
  const ok = await getHub(c.env).deleteArtifact(c.req.param("id"));
  return c.json({ ok });
});

artifactRoutes.get("/api/artifacts/:id/versions/:version", async (c) => {
  const version = parseStrictVersion(c.req.param("version"));
  const found = await getHub(c.env).getArtifactVersion(c.req.param("id"), version);
  if (!found) throw notFound("产出物版本不存在");
  return c.json(found);
});

artifactRoutes.get("/api/artifacts/:id/versions/:version/download", async (c) => {
  const version = parseStrictVersion(c.req.param("version"));
  const found = await getHub(c.env).getArtifactVersion(c.req.param("id"), version);
  if (!found) throw notFound("产出物版本不存在");
  const { revision } = found;
  const filename = buildSafeArtifactFilename(
    revision.title,
    revision.artifact_id,
    revision.version,
  );
  const isSafeImage = isSafeBitmapArtifact(revision.type, revision.mime_type);
  const safeMime = safeDownloadMime(revision.mime_type, isSafeImage);

  if (revision.r2_key) {
    const object = await c.env.MEDIA.get(revision.r2_key);
    if (!object) throw notFound("产出物文件实体不存在");
    const objectMime = object.httpMetadata?.contentType ?? revision.mime_type;
    const downloadMime = safeDownloadMime(
      objectMime,
      isSafeImage && isSafeBitmapArtifact(revision.type, objectMime),
    );
    return new Response(object.body, {
      headers: {
        "content-type": downloadMime,
        "content-disposition": buildAttachmentDisposition(filename),
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  }

  const contentType =
    safeMime.startsWith("text/") || safeMime === "application/json"
      ? `${safeMime}; charset=utf-8`
      : safeMime;
  return new Response(revision.content_text ?? "", {
    headers: {
      "content-type": contentType,
      "content-disposition": buildAttachmentDisposition(filename),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});

/* ------------------------------------------------------------------ */
/* Public share management (owner session Cookie + same-origin only)   */
/* ------------------------------------------------------------------ */

artifactRoutes.use("/api/artifacts/:id/share", async (c, next) => {
  await next();
  c.res.headers.set("x-robots-tag", "noindex, nofollow");
});

artifactRoutes.get("/api/artifacts/:id/share", requireOwnerCookieSameOrigin, async (c) => {
  const state = await getHub(c.env).getArtifactShare(c.req.param("id"));
  if (!state) throw notFound("产出物不存在");
  return c.json(state);
});

artifactRoutes.post("/api/artifacts/:id/share", requireOwnerCookieSameOrigin, async (c) => {
  const body = await readJson(c, createArtifactShareSchema);
  const token = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const state = await getHub(c.env).createArtifactShare({
    artifactId: c.req.param("id"),
    version: body.version,
    expectedShareEpoch: body.expected_share_epoch,
    tokenHash,
  });
  return c.json(
    {
      share_epoch: state.share_epoch,
      share: state.share,
      share_path: `/share/${token}`,
    },
    201,
  );
});

artifactRoutes.put("/api/artifacts/:id/share", requireOwnerCookieSameOrigin, async (c) => {
  const body = await readJson(c, updateArtifactShareSchema);
  const state = await getHub(c.env).updateArtifactShare({
    artifactId: c.req.param("id"),
    version: body.version,
    bindingId: body.binding_id,
  });
  return c.json(state);
});

artifactRoutes.delete("/api/artifacts/:id/share", requireOwnerCookieSameOrigin, async (c) => {
  const rawIfMatch = c.req.header("If-Match")?.trim() ?? "";
  const bindingId = rawIfMatch
    .replace(/^W\//i, "")
    .replace(/^"(.*)"$/, "$1")
    .trim();
  if (!bindingId) throw badRequest("撤销分享必须提供 If-Match 绑定标识");
  const state = await getHub(c.env).deleteArtifactShare({
    artifactId: c.req.param("id"),
    bindingId,
  });
  return c.json(state);
});
