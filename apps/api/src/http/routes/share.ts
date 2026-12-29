import { Hono } from "hono";
import { z } from "zod";
import type { PublicArtifactShare } from "../../durable/artifact-shares";
import { getHub } from "../../durable/user-hub";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import type { Env } from "../../env";
import { sha256Hex } from "../../lib/secrets";
import { createArtifactShareResponseSchema } from "@shiguang/shared";
import { safeArtifactFilename, safeDownloadMime } from "../artifact-download";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

const createShareSchema = z
  .object({
    version: z.number().int().positive().safe(),
    expected_share_epoch: z.number().int().nonnegative().safe(),
  })
  .strict();

const updateShareSchema = z
  .object({
    version: z.number().int().positive().safe(),
    binding_id: z.string().trim().min(1).max(200),
  })
  .strict();

const shareEnabled = (env: Env): boolean =>
  env.PUBLIC_SHARE_ENABLED === "true" &&
  env.RECOVERY_MODE !== "true" &&
  env.MAINTENANCE_MODE !== "true";

const shareTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const bindingPattern = /^[A-Za-z0-9_-]{1,200}$/;

const hubForSharing = (env: Env) => getHub(env);

const readIfMatch = (request: Request): string => {
  const raw = request.headers.get("If-Match")?.trim();
  if (!raw) throw badRequest("缺少 If-Match");
  const value = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!bindingPattern.test(value)) throw badRequest("If-Match 不合法");
  return value;
};

const noStoreHeaders = (contentType?: string): Headers => {
  const headers = new Headers({
    "cache-control": "private, no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
    "x-content-type-options": "nosniff",
  });
  if (contentType) headers.set("content-type", contentType);
  return headers;
};

/** Public share misses are deliberately empty so they cannot disclose route or token data. */
export const publicShareNotFound = (): Response =>
  new Response(null, { status: 404, headers: noStoreHeaders() });

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const publicType = (type: string): string =>
  (
    ({ web: "web", document: "document", data: "data", file: "file", code: "code" }) as Record<
      string,
      string
    >
  )[type] ?? "file";

const shareUrl = (token: string): string => `/share/${token}`;

const randomNonce = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

const safeJsonScript = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

export const renderPublicArtifactHtml = (
  token: string,
  share: PublicArtifactShare,
  nonce?: string,
): string => {
  const download = `/share/${token}/download/${share.binding_id}`;
  const title = escapeHtml(share.title);
  const mime = escapeHtml(safeDownloadMime(share.mime_type, "public"));
  const type = escapeHtml(publicType(share.type));
  const size = escapeHtml(String(share.size_bytes));
  const isWeb = share.type === "web" && share.content_text !== null && Boolean(nonce);
  const content =
    share.content_text === null
      ? `<p><a href="${escapeHtml(download)}">下载原件</a></p>`
      : isWeb
        ? `<iframe id="sg-preview" src="/artifact-preview.html" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${title}" style="width:100%;height:70vh;border:0;display:block"></iframe><script type="application/json" id="sg-payload">${safeJsonScript({ html: share.content_text })}</script><script nonce="${escapeHtml(nonce!)}">(function(){var f=document.getElementById("sg-preview"),p=document.getElementById("sg-payload");if(!f||!p)return;var sent=false,data=JSON.parse(p.textContent||"{}");function send(){if(sent||!f.contentWindow)return;sent=true;f.contentWindow.postMessage({type:"shiguang:artifact-preview",version:1,html:data.html||""},"*");}window.addEventListener("message",function(e){if(e.source===f.contentWindow&&e.data&&e.data.type==="shiguang:preview-ready")send();});f.addEventListener("load",send);})();</script><noscript><pre>${escapeHtml(share.content_text)}</pre></noscript><p><a href="${escapeHtml(download)}">下载原件</a></p>`
        : `<pre>${escapeHtml(share.content_text)}</pre><p><a href="${escapeHtml(download)}">下载原件</a></p>`;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:72rem;margin:2rem auto;padding:0 1rem;color:#111}dl{display:flex;gap:1.5rem;flex-wrap:wrap}dt{font-weight:600}dd{margin:0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f5f5;padding:1rem}</style></head><body><main><h1>${title}</h1><dl><div><dt>版本</dt><dd>${share.version}</dd></div><div><dt>类型</dt><dd>${type}</dd></div><div><dt>MIME</dt><dd>${mime}</dd></div><div><dt>大小</dt><dd>${size}</dd></div></dl>${content}</main></body></html>`;
  return html;
};

const publicPage = (token: string, share: PublicArtifactShare): Response => {
  const isWeb = share.type === "web" && share.content_text !== null;
  const nonce = isWeb ? randomNonce() : undefined;
  const headers = noStoreHeaders("text/html; charset=utf-8");
  if (nonce) {
    headers.set(
      "content-security-policy",
      `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src 'self'`,
    );
  }
  return new Response(renderPublicArtifactHtml(token, share, nonce), {
    status: 200,
    headers,
  });
};

export const shareRoutes = new Hono<AppEnv>();

/* Owner-only management surface. requireAuth in middleware.ts enforces owner cookie & same-origin CSRF guards. */
shareRoutes.get("/api/artifacts/:id/share", async (c) => {
  const state = await hubForSharing(c.env).getArtifactShareState(c.req.param("id"));
  if (!state) throw notFound("交付不存在");
  return c.json(state);
});

shareRoutes.post("/api/artifacts/:id/share", async (c) => {
  const body = await readJson(c, createShareSchema);
  if (!shareEnabled(c.env)) throw forbidden("公开分享未启用");
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  const created = await hubForSharing(c.env).createArtifactShare({
    artifactId: c.req.param("id"),
    version: body.version,
    expectedShareEpoch: body.expected_share_epoch,
    tokenHash: await sha256Hex(token),
  });
  if (!("share" in created))
    throw created.error === "not_found" ? notFound("交付不存在") : conflict("分享状态已变化");
  const result = createArtifactShareResponseSchema.safeParse({ ...created, url: shareUrl(token) });
  if (!result.success) throw badRequest("无法确认所选版本");
  return c.json(result.data, 201);
});

shareRoutes.put("/api/artifacts/:id/share", async (c) => {
  const body = await readJson(c, updateShareSchema);
  if (!shareEnabled(c.env)) throw forbidden("公开分享未启用");
  const state = await hubForSharing(c.env).updateArtifactShare({
    artifactId: c.req.param("id"),
    version: body.version,
    bindingId: body.binding_id,
  });
  if ("error" in state)
    throw state.error === "not_found" ? notFound("交付不存在") : conflict("分享状态已变化");
  return c.json(state);
});

shareRoutes.delete("/api/artifacts/:id/share", async (c) => {
  const bindingId = readIfMatch(c.req.raw);
  const state = await hubForSharing(c.env).revokeArtifactShare({
    artifactId: c.req.param("id"),
    bindingId,
  });
  if ("error" in state)
    throw state.error === "not_found" ? notFound("交付不存在") : conflict("分享状态已变化");
  return c.json({ ok: true, ...state });
});

const disabledPublicShare = (): Response => publicShareNotFound();

shareRoutes.get("/share/:token", async (c) => {
  if (!shareEnabled(c.env)) return disabledPublicShare();
  const token = c.req.param("token");
  if (!shareTokenPattern.test(token)) return disabledPublicShare();
  const share = await hubForSharing(c.env).resolveArtifactShare(await sha256Hex(token));
  if (!share) return disabledPublicShare();
  if (share.r2_key && !(await c.env.MEDIA.head(share.r2_key))) return disabledPublicShare();
  return publicPage(token, share);
});

shareRoutes.get("/share/:token/download/:binding_id", async (c) => {
  if (!shareEnabled(c.env)) return disabledPublicShare();
  const token = c.req.param("token");
  const bindingId = c.req.param("binding_id");
  if (!shareTokenPattern.test(token) || !bindingPattern.test(bindingId))
    return disabledPublicShare();
  const share = await hubForSharing(c.env).resolveArtifactShareDownload(
    await sha256Hex(token),
    bindingId,
  );
  if (!share) return disabledPublicShare();

  const safeMime = safeDownloadMime(share.mime_type, "public");
  if (share.r2_key) {
    const object = await c.env.MEDIA.get(share.r2_key);
    if (!object) return disabledPublicShare();
    const headers = noStoreHeaders(safeMime);
    headers.set(
      "content-disposition",
      `attachment; filename="${encodeURIComponent(safeArtifactFilename(share.title, share.version))}"`,
    );
    return new Response(object.body, { status: 200, headers });
  }

  const headers = noStoreHeaders(
    safeMime === "application/octet-stream"
      ? "application/octet-stream"
      : "text/plain; charset=utf-8",
  );
  headers.set(
    "content-disposition",
    `attachment; filename="${encodeURIComponent(safeArtifactFilename(share.title, share.version))}"`,
  );
  return new Response(share.content_text ?? "", { status: 200, headers });
});
