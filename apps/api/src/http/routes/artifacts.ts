import { Hono } from "hono";
import { artifactListQuerySchema, publishArtifactInputSchema } from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { ApiError, badRequest, forbidden, notFound } from "../../lib/errors";
import { sha256Hex } from "../../lib/secrets";
import { r2MediaStore } from "../../services/media";
import { safeArtifactFilename, safeDownloadMime } from "../artifact-download";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const artifactRoutes = new Hono<AppEnv>();

const parseVersion = (value: string) => {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw badRequest("版本号不合法");
  }
  return Number(value);
};

artifactRoutes.get("/api/artifacts", async (c) => {
  const query = readQuery(c, artifactListQuerySchema);
  return c.json(await getHub(c.env).listArtifacts(query));
});

artifactRoutes.post("/api/artifacts", async (c) => {
  const body = await readJson(c, publishArtifactInputSchema);
  const result = await getHub(c.env).publishArtifactResult(body);
  if (!result.ok) {
    if (result.error === "version_conflict") {
      return c.json(
        {
          error: { code: "VERSION_CONFLICT", message: result.message },
          ...(result.current_version !== undefined
            ? { current_version: result.current_version }
            : {}),
        },
        409,
      );
    }
    if (result.error === "not_found") throw notFound(result.message);
    if (result.error === "forbidden") throw forbidden(result.message);
    throw badRequest(result.message);
  }
  return c.json(
    { artifact: result.artifact, revision: result.revision, isNew: result.isNew },
    result.isNew ? 201 : 200,
  );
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

artifactRoutes.post("/api/artifacts/:id/restore", async (c) => {
  const result = await getHub(c.env).restoreArtifact(c.req.param("id"));
  if (result.status === "not_found") throw notFound("产出物不存在");
  if (result.status === "expired") {
    return c.json(
      { error: { code: "ARTIFACT_RESTORE_EXPIRED", message: "已超过 30 天恢复期限" } },
      410,
    );
  }
  return c.json({ artifact: result.artifact, already_active: result.alreadyActive });
});

artifactRoutes.get("/api/artifacts/:id/versions/:version", async (c) => {
  const version = parseVersion(c.req.param("version"));
  const found = await getHub(c.env).getArtifactVersion(c.req.param("id"), version);
  if (!found) throw notFound("产出物版本不存在");
  return c.json(found);
});

artifactRoutes.get("/api/artifacts/:id/versions/:version/download", async (c) => {
  const version = parseVersion(c.req.param("version"));
  const found = await getHub(c.env).getArtifactVersion(c.req.param("id"), version);
  if (!found) throw notFound("产出物版本不存在");
  const { revision } = found;
  const filename = safeArtifactFilename(revision.title, revision.version, revision.artifact_id);
  const mime = safeDownloadMime(revision.mime_type, "private");

  if (revision.r2_key) {
    const object = await r2MediaStore(c.env.MEDIA).get(revision.r2_key);
    if (!object) throw notFound("产出物文件实体不存在");
    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
    if (revision.sha256) {
      const actual = await sha256Hex(bytes);
      if (actual !== revision.sha256.trim().toLowerCase()) {
        throw new ApiError(500, "CHECKSUM_MISMATCH", "交付内容校验失败");
      }
    }
    return new Response(bytes, {
      headers: {
        "content-type": mime,
        "content-disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  }

  const text = revision.content_text ?? "";
  if (revision.sha256) {
    const actual = await sha256Hex(new TextEncoder().encode(text));
    if (actual !== revision.sha256.trim().toLowerCase()) {
      throw new ApiError(500, "CHECKSUM_MISMATCH", "交付内容校验失败");
    }
  }
  return new Response(text, {
    headers: {
      "content-type": mime.startsWith("text/") ? `${mime}; charset=utf-8` : mime,
      "content-disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});
