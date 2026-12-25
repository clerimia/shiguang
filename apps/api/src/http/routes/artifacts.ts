import { Hono } from "hono";
import { artifactListQuerySchema, publishArtifactInputSchema } from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const artifactRoutes = new Hono<AppEnv>();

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
  const version = Number(c.req.param("version"));
  if (!Number.isSafeInteger(version) || version < 1) throw badRequest("版本号不合法");
  const found = await getHub(c.env).getArtifactVersion(c.req.param("id"), version);
  if (!found) throw notFound("产出物版本不存在");
  return c.json(found);
});

artifactRoutes.get("/api/artifacts/:id/versions/:version/download", async (c) => {
  const version = Number(c.req.param("version"));
  if (!Number.isSafeInteger(version) || version < 1) throw badRequest("版本号不合法");
  const found = await getHub(c.env).getArtifactVersion(c.req.param("id"), version);
  if (!found) throw notFound("产出物版本不存在");
  const { artifact, revision } = found;
  const safeName = artifact.title.replace(/[^\p{L}\p{N}_.-]+/gu, "_").slice(0, 80) || artifact.id;
  const filename = `${safeName}-v${revision.version}`;

  if (revision.r2_key) {
    const object = await c.env.MEDIA.get(revision.r2_key);
    if (!object) throw notFound("产出物文件实体不存在");
    return new Response(object.body, {
      headers: {
        "content-type": object.httpMetadata?.contentType ?? revision.mime_type,
        "content-disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  }

  return new Response(revision.content_text ?? "", {
    headers: {
      "content-type": `${revision.mime_type}; charset=utf-8`,
      "content-disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});
