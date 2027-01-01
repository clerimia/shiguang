import { Hono, type Context } from "hono";
import { clientEventIdSchema } from "@shiguang/shared";
import {
  createMomentSchema,
  createTagSchema,
  createThreadSchema,
  momentCaptureRequestSchema,
  momentListQuerySchema,
  updateMomentSchema,
  updateTagSchema,
  updateThreadSchema,
  type MomentAttachmentInput,
} from "@shiguang/shared/moments";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound, unauthorized } from "../../lib/errors";
import { fetchLinkTitle } from "../../services/link-preview";
import { classifyMomentUpload, r2MediaStore } from "../../services/media";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const momentRoutes = new Hono<AppEnv>();

const scheduleLinkEnrichment = (
  c: Context<AppEnv>,
  links: Array<{ id: string; url: string }>,
): void => {
  if (links.length === 0) return;
  const hub = getHub(c.env);
  const work = Promise.allSettled(
    links.map(async (link) => {
      const preview = await fetchLinkTitle(link.url);
      if (preview.title || preview.domain) {
        await hub.applyMomentLinkPreview(link.id, preview);
      }
    }),
  );
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // Test runtimes or non-Worker contexts may lack executionCtx.
    void work;
  }
};

momentRoutes.get("/api/moments", async (c) => {
  const query = readQuery(c, momentListQuerySchema);
  return c.json(await getHub(c.env).listMoments(query));
});

momentRoutes.post("/api/moments", async (c) => {
  const body = await readJson(c, createMomentSchema);
  const result = await getHub(c.env).createMoment(body);
  if (result.deleted) {
    return c.json(
      { error: { code: "MOMENT_DELETED", message: "记录已删除", id: result.deletedId } },
      410,
    );
  }
  scheduleLinkEnrichment(c, result.linksToEnrich);
  return c.json(result.moment, 201);
});

const MAX_CAPTURE_FILES = 10;

const validateUpload = (file: File) => {
  if (file.size === 0) throw badRequest("文件为空");
  const spec = classifyMomentUpload(file.type, file.name);
  if (!spec) throw badRequest("不支持的文件类型（仅支持常见图片、音频和文档）");
  if (file.size > spec.maxBytes) {
    const maxMb = Math.round(spec.maxBytes / (1024 * 1024));
    throw badRequest(`文件不能超过 ${maxMb}MB`);
  }
  return { file, spec };
};

const parseCaptureTags = (rawValues: Array<string | File>): string[] => {
  const tags: string[] = [];
  for (const entry of rawValues) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.trim()) tags.push(item.trim());
          }
          continue;
        }
      } catch {
        // fall through to comma split
      }
    }
    for (const part of trimmed.split(/[,，]/)) {
      const clean = part.trim();
      if (clean) tags.push(clean);
    }
  }
  return [...new Set(tags)].slice(0, 20).map((t) => t.slice(0, 40));
};

const readOptionalDurationMs = (raw: string | File | null): number | undefined => {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.round(parsed);
};

// Write-only external capture webhook (authenticated by encrypted capture token, NOT session cookie).
// Supports both application/json ({ id, created }) and multipart/form-data (returns Moment).
momentRoutes.post("/api/moments/capture", async (c) => {
  const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const headerToken = c.req.header("x-capture-token");
  const candidate = bearer ?? headerToken;
  const hub = getHub(c.env);
  const valid = await hub.verifyMomentCaptureToken(candidate);
  if (!valid) throw unauthorized("捕获凭证无效或未启用");

  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData().catch(() => null);
    if (!form) throw badRequest("无法解析 multipart/form-data");

    const files: File[] = [];
    for (const field of ["file", "files"]) {
      for (const item of form.getAll(field)) {
        if (item instanceof File) files.push(item);
      }
    }
    if (files.length > MAX_CAPTURE_FILES) {
      throw badRequest(`单次最多上传 ${MAX_CAPTURE_FILES} 个文件`);
    }

    const rawContent = form.get("content");
    const content = typeof rawContent === "string" ? rawContent.trim() : "";

    const rawUrl = form.get("url");
    const urlStr = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (urlStr) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr);
      } catch {
        throw badRequest("url 格式无效");
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw badRequest("仅支持 http 或 https 链接");
      }
    }

    if (!content && !urlStr && files.length === 0) {
      throw badRequest("content、url 或 file 至少需要一项");
    }

    const rawThreadTitle = form.get("thread_title");
    const threadTitle =
      typeof rawThreadTitle === "string" && rawThreadTitle.trim()
        ? rawThreadTitle.trim()
        : undefined;

    const rawHappenedAt = form.get("happened_at");
    let happenedAt: string | undefined;
    if (typeof rawHappenedAt === "string" && rawHappenedAt.trim()) {
      const candidateAt = rawHappenedAt.trim();
      if (Number.isNaN(Date.parse(candidateAt))) {
        throw badRequest("happened_at 时间格式无效");
      }
      happenedAt = candidateAt;
    }

    const rawPinned = form.get("pinned");
    const pinned =
      typeof rawPinned === "string" && (rawPinned.trim() === "true" || rawPinned.trim() === "1")
        ? true
        : undefined;

    const rawClientEventId = form.get("client_event_id");
    let clientEventId: string | undefined;
    if (typeof rawClientEventId === "string" && rawClientEventId.trim()) {
      const checked = clientEventIdSchema.safeParse(rawClientEventId.trim());
      if (!checked.success) throw badRequest("client_event_id 格式无效");
      clientEventId = checked.data;
    }

    const tags = parseCaptureTags(form.getAll("tags"));
    const durationMs = readOptionalDurationMs(form.get("duration_ms"));

    // Validate all files BEFORE uploading anything to R2.
    const validatedFiles = files.map(validateUpload);

    const media = r2MediaStore(c.env.MEDIA);
    const uploadedKeys: string[] = [];
    const attachments: MomentAttachmentInput[] = [];
    const cleanupUploaded = async () => {
      if (uploadedKeys.length === 0) return;
      await Promise.allSettled(uploadedKeys.map((key) => media.delete(key)));
    };

    try {
      for (const { file, spec } of validatedFiles) {
        const key = `moments/owner/${crypto.randomUUID()}.${spec.ext}`;
        await media.put(key, file.stream(), spec.mimeType);
        uploadedKeys.push(key);
        attachments.push({
          kind: spec.kind,
          r2_key: key,
          ...(file.name ? { filename: file.name.slice(0, 255) } : {}),
          mime_type: spec.mimeType,
          size_bytes: file.size,
          ...(spec.kind === "audio" && durationMs !== undefined ? { duration_ms: durationMs } : {}),
        });
      }
      if (urlStr) {
        attachments.push({ kind: "link", url: urlStr });
      }

      const parsed = createMomentSchema.safeParse({
        ...(content ? { content } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(threadTitle ? { thread_title: threadTitle } : {}),
        ...(happenedAt ? { happened_at: happenedAt } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        ...(clientEventId ? { client_event_id: clientEventId } : {}),
      });
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? "参数不合法");
      }

      const created = await hub.createMoment(parsed.data);
      if (created.deleted) {
        await cleanupUploaded();
        return c.json({ id: created.deletedId, created: false, deleted: true }, 200);
      }
      if (created.deduplicated) {
        await cleanupUploaded();
      } else {
        uploadedKeys.length = 0; // The committed Moment now owns these objects.
        scheduleLinkEnrichment(c, created.linksToEnrich);
      }
      return c.json(created.moment, 201);
    } catch (error) {
      await cleanupUploaded();
      throw error;
    }
  }

  const { url, ...input } = await readJson(c, momentCaptureRequestSchema);
  const result = await hub.createMoment({
    ...input,
    ...(url ? { attachments: [{ kind: "link", url }] } : {}),
  });
  if (result.deleted) {
    return c.json({ id: result.deletedId, created: false, deleted: true }, 200);
  }
  scheduleLinkEnrichment(c, result.linksToEnrich);
  return c.json({ id: result.moment.id, created: !result.deduplicated }, 201);
});

momentRoutes.post("/api/moments/media", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw badRequest("缺少 file 字段");
  const { spec } = validateUpload(file);
  const durationMs = readOptionalDurationMs(form?.get("duration_ms") ?? null) ?? null;
  const key = `moments/owner/${crypto.randomUUID()}.${spec.ext}`;
  const media = r2MediaStore(c.env.MEDIA);
  await media.put(key, file.stream(), spec.mimeType);
  try {
    await getHub(c.env).registerPendingMomentUpload(key);
  } catch (error) {
    await media.delete(key).catch(() => undefined);
    throw error;
  }
  return c.json(
    {
      kind: spec.kind,
      r2_key: key,
      url: `/api/media/${key}`,
      filename: file.name || null,
      mime_type: spec.mimeType,
      size_bytes: file.size,
      duration_ms: durationMs,
      width: null,
      height: null,
    },
    201,
  );
});

/* Threads CRUD */
momentRoutes.get("/api/moments/threads", async (c) => {
  return c.json({ items: await getHub(c.env).listThreads() });
});

momentRoutes.post("/api/moments/threads", async (c) => {
  const body = await readJson(c, createThreadSchema);
  return c.json(await getHub(c.env).createThread(body.title), 201);
});

momentRoutes.get("/api/moments/threads/:id", async (c) => {
  const detail = await getHub(c.env).getThreadDetail(c.req.param("id"));
  if (!detail) throw notFound("线索不存在");
  return c.json(detail);
});

momentRoutes.patch("/api/moments/threads/:id", async (c) => {
  const body = await readJson(c, updateThreadSchema);
  const updated = await getHub(c.env).renameThread(c.req.param("id"), body.title);
  if (!updated) throw notFound("线索不存在");
  return c.json(updated);
});

momentRoutes.delete("/api/moments/threads/:id", async (c) => {
  const ok = await getHub(c.env).deleteThread(c.req.param("id"));
  return c.json({ ok });
});

/* Tags CRUD */
momentRoutes.get("/api/moments/tags", async (c) => {
  return c.json({ items: await getHub(c.env).listTags() });
});

momentRoutes.post("/api/moments/tags", async (c) => {
  const body = await readJson(c, createTagSchema);
  return c.json(await getHub(c.env).createTag(body), 201);
});

momentRoutes.patch("/api/moments/tags/:id", async (c) => {
  const body = await readJson(c, updateTagSchema);
  const updated = await getHub(c.env).updateTag(c.req.param("id"), body);
  if (!updated) throw notFound("标签不存在");
  return c.json(updated);
});

momentRoutes.delete("/api/moments/tags/:id", async (c) => {
  const ok = await getHub(c.env).deleteTag(c.req.param("id"));
  return c.json({ ok });
});

momentRoutes.get("/api/moments/trash", async (c) => {
  const limitRaw = c.req.query("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;
  return c.json({ items: await getHub(c.env).listDeletedMoments(limit) });
});

momentRoutes.get("/api/moments/:id", async (c) => {
  const moment = await getHub(c.env).getMoment(c.req.param("id"));
  if (!moment) throw notFound("记录不存在");
  return c.json(moment);
});

momentRoutes.post("/api/moments/:id/restore", async (c) => {
  const result = await getHub(c.env).restoreMoment(c.req.param("id"));
  if (result.status === "not_found") throw notFound("记录不存在");
  if (result.status === "expired") {
    return c.json(
      { error: { code: "MOMENT_RESTORE_EXPIRED", message: "已超过 30 天恢复期限" } },
      410,
    );
  }
  return c.json({ moment: result.moment, already_active: result.alreadyActive });
});

momentRoutes.patch("/api/moments/:id", async (c) => {
  const body = await readJson(c, updateMomentSchema);
  const { moment, linksToEnrich } = await getHub(c.env).updateMoment(c.req.param("id"), body);
  scheduleLinkEnrichment(c, linksToEnrich);
  return c.json(moment);
});

momentRoutes.delete("/api/moments/:id", async (c) => {
  const ok = await getHub(c.env).deleteMoment(c.req.param("id"));
  return c.json({ ok });
});
