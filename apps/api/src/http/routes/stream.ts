import { Hono, type Context } from "hono";
import {
  clientEventIdSchema,
  createStreamEntrySchema,
  createStreamTagSchema,
  createStreamThreadSchema,
  streamCaptureRequestSchema,
  streamListQuerySchema,
  updateStreamEntrySchema,
  updateStreamTagSchema,
  updateStreamThreadSchema,
  type StreamAttachmentInput,
} from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound, unauthorized } from "../../lib/errors";
import { fetchLinkTitle } from "../../services/link-preview";
import { classifyStreamUpload, r2MediaStore } from "../../services/media";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const streamRoutes = new Hono<AppEnv>();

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
        await hub.applyStreamLinkPreview(link.id, preview);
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

streamRoutes.get("/api/stream", async (c) => {
  const query = readQuery(c, streamListQuerySchema);
  return c.json(await getHub(c.env).listStream(query));
});

streamRoutes.post("/api/stream", async (c) => {
  const body = await readJson(c, createStreamEntrySchema);
  const { entry, linksToEnrich } = await getHub(c.env).createStreamWithLinks(body);
  scheduleLinkEnrichment(c, linksToEnrich);
  return c.json(entry, 201);
});

const MAX_CAPTURE_FILES = 10;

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
// Supports both application/json (backward-compatible { id, created }) and multipart/form-data (returns StreamEntry).
streamRoutes.post("/api/stream/capture", async (c) => {
  const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const headerToken = c.req.header("x-capture-token");
  const candidate = bearer ?? headerToken;
  const hub = getHub(c.env);
  const valid = await hub.verifyStreamCaptureToken(candidate);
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
    const validatedFiles = files.map((file) => {
      if (file.size === 0) throw badRequest("文件为空");
      const spec = classifyStreamUpload(file.type, file.name);
      if (!spec) {
        throw badRequest("不支持的文件类型（仅支持常见图片、音频和文档）");
      }
      if (file.size > spec.maxBytes) {
        const maxMb = Math.round(spec.maxBytes / (1024 * 1024));
        throw badRequest(`文件不能超过 ${maxMb}MB`);
      }
      return { file, spec };
    });

    const media = r2MediaStore(c.env.MEDIA);
    const uploadedKeys: string[] = [];
    const attachments: StreamAttachmentInput[] = [];
    const cleanupUploaded = async () => {
      if (uploadedKeys.length === 0) return;
      await Promise.allSettled(uploadedKeys.map((key) => media.delete(key)));
    };

    try {
      for (const { file, spec } of validatedFiles) {
        const key = `stream/owner/${crypto.randomUUID()}.${spec.ext}`;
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

      const parsed = createStreamEntrySchema.safeParse({
        ...(content ? { content } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(threadTitle ? { thread_title: threadTitle } : {}),
        ...(happenedAt ? { happened_at: happenedAt } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        ...(clientEventId ? { client_event_id: clientEventId } : {}),
      });
      if (!parsed.success) {
        await cleanupUploaded();
        throw badRequest(parsed.error.issues[0]?.message ?? "参数不合法");
      }

      const { entry, linksToEnrich, deduplicated } = await hub.createStreamWithLinks(parsed.data);
      if (deduplicated) {
        await cleanupUploaded();
      } else {
        scheduleLinkEnrichment(c, linksToEnrich);
      }
      return c.json(entry, 201);
    } catch (error) {
      await cleanupUploaded();
      throw error;
    }
  }

  const body = await readJson(c, streamCaptureRequestSchema);
  const result = await hub.captureStream(body);
  scheduleLinkEnrichment(c, result.linksToEnrich);
  return c.json({ id: result.id, created: result.created }, 201);
});

streamRoutes.post("/api/stream/media", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw badRequest("缺少 file 字段");
  if (file.size === 0) throw badRequest("文件为空");

  const spec = classifyStreamUpload(file.type, file.name);
  if (!spec) {
    throw badRequest("不支持的文件类型（仅支持常见图片、音频和文档）");
  }
  if (file.size > spec.maxBytes) {
    const maxMb = Math.round(spec.maxBytes / (1024 * 1024));
    throw badRequest(`文件不能超过 ${maxMb}MB`);
  }

  let durationMs: number | null = null;
  const rawDuration = form?.get("duration_ms");
  if (typeof rawDuration === "string" && rawDuration.trim()) {
    const parsed = Number(rawDuration);
    if (Number.isFinite(parsed) && parsed >= 0) {
      durationMs = Math.round(parsed);
    }
  }

  const key = `stream/owner/${crypto.randomUUID()}.${spec.ext}`;
  await r2MediaStore(c.env.MEDIA).put(key, file.stream(), spec.mimeType);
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

/* Threads CRUD (registered BEFORE /api/stream/:rootId) */
streamRoutes.get("/api/stream/threads", async (c) => {
  return c.json({ items: await getHub(c.env).listStreamThreads() });
});

streamRoutes.post("/api/stream/threads", async (c) => {
  const body = await readJson(c, createStreamThreadSchema);
  return c.json(await getHub(c.env).createStreamThread(body.title), 201);
});

streamRoutes.get("/api/stream/threads/:id", async (c) => {
  const detail = await getHub(c.env).getStreamThreadDetail(c.req.param("id"));
  if (!detail) throw notFound("线索不存在");
  return c.json(detail);
});

streamRoutes.patch("/api/stream/threads/:id", async (c) => {
  const body = await readJson(c, updateStreamThreadSchema);
  const updated = await getHub(c.env).renameStreamThread(c.req.param("id"), body.title);
  if (!updated) throw notFound("线索不存在");
  return c.json(updated);
});

streamRoutes.delete("/api/stream/threads/:id", async (c) => {
  const ok = await getHub(c.env).deleteStreamThread(c.req.param("id"));
  return c.json({ ok });
});

/* Tags CRUD (registered BEFORE /api/stream/:rootId) */
streamRoutes.get("/api/stream/tags", async (c) => {
  return c.json({ items: await getHub(c.env).listStreamTags() });
});

streamRoutes.post("/api/stream/tags", async (c) => {
  const body = await readJson(c, createStreamTagSchema);
  return c.json(await getHub(c.env).createStreamTag(body), 201);
});

streamRoutes.patch("/api/stream/tags/:id", async (c) => {
  const body = await readJson(c, updateStreamTagSchema);
  const updated = await getHub(c.env).updateStreamTag(c.req.param("id"), body);
  if (!updated) throw notFound("标签不存在");
  return c.json(updated);
});

streamRoutes.delete("/api/stream/tags/:id", async (c) => {
  const ok = await getHub(c.env).deleteStreamTag(c.req.param("id"));
  return c.json({ ok });
});

/* Legacy thread/reply routes retained for backward compatibility */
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
  const { entry, linksToEnrich } = await getHub(c.env).updateStreamWithLinks(
    c.req.param("id"),
    body,
  );
  scheduleLinkEnrichment(c, linksToEnrich);
  return c.json(entry);
});

streamRoutes.delete("/api/stream/:id", async (c) => {
  const ok = await getHub(c.env).deleteStream(c.req.param("id"));
  return c.json({ ok });
});
