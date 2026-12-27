import { Hono } from "hono";
import { safeDownloadMime } from "../../durable/repos/artifacts";
import { getHub } from "../../durable/user-hub";
import { base64UrlEncode } from "../../lib/crypto";
import { sha256Hex } from "../../lib/secrets";
import { detectSafeBitmapMime } from "../../services/media";
import type { AppEnv } from "../types";
import { buildAttachmentDisposition, buildSafeArtifactFilename } from "./artifacts";

export const shareRoutes = new Hono<AppEnv>();

const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

const FORBIDDEN_OVERRIDE_KEYS = [
  "v",
  "version",
  "artifact_id",
  "id",
  "path",
  "key",
  "r2_key",
  "task_id",
  "run_id",
  "source_machine_id",
  "source_machine_path",
] as const;

const SHARE_BASE_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

const notFoundShare = (): Response =>
  new Response("Not Found", {
    status: 404,
    headers: {
      ...SHARE_BASE_HEADERS,
      "content-type": "text/plain; charset=utf-8",
    },
  });

const hasOverrideQueryParam = (url: URL): boolean =>
  FORBIDDEN_OVERRIDE_KEYS.some((key) => url.searchParams.has(key));

export const escapeHtml = (input: string): string =>
  input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const safeJsonForScript = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

const formatByteSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

const renderShareHtml = (params: {
  token: string;
  bindingId: string;
  title: string;
  version: number;
  type: "document" | "code" | "data" | "file" | "web";
  mimeType: string;
  sizeBytes: number;
  language: string | null;
  contentText: string | null;
  isSafeImage: boolean;
}): { html: string; csp: string } => {
  const scriptNonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(18)));
  const downloadHref = `/share/${encodeURIComponent(params.token)}/download/${encodeURIComponent(params.bindingId)}`;
  const escapedTitle = escapeHtml(params.title);
  const escapedMeta = `v${params.version} · ${escapeHtml(formatByteSize(params.sizeBytes))}`;
  const langLabel = params.language ? ` · ${escapeHtml(params.language)}` : "";

  let bodyHtml: string;
  let scriptHtml = "";

  if (params.type === "document") {
    bodyHtml = `<article class="doc">${escapeHtml(params.contentText ?? "")}</article>`;
  } else if (params.type === "data") {
    bodyHtml = `<pre class="code"><code>${escapeHtml(params.contentText ?? "")}</code></pre>`;
  } else if (params.type === "code") {
    bodyHtml = `
      <div class="code-bar">
        <span class="meta">${escapeHtml(params.language ?? params.mimeType)}</span>
        <button type="button" id="copy-btn" class="btn">复制</button>
      </div>
      <pre class="code"><code id="code-content">${escapeHtml(params.contentText ?? "")}</code></pre>`;
    scriptHtml = `<script nonce="${scriptNonce}">(function(){var b=document.getElementById("copy-btn"),el=document.getElementById("code-content");if(!b||!el||!navigator.clipboard)return;b.addEventListener("click",function(){navigator.clipboard.writeText(el.textContent||"").then(function(){b.textContent="已复制";setTimeout(function(){b.textContent="复制";},1500);}).catch(function(){});});})();</script>`;
  } else if (params.type === "file") {
    if (params.isSafeImage) {
      const inlineHref = `${downloadHref}?inline=1`;
      bodyHtml = `<div class="media-wrap"><img src="${escapeHtml(inlineHref)}" alt="${escapedTitle}" referrerpolicy="no-referrer"></div>`;
    } else {
      bodyHtml = `<div class="file-box"><p class="meta">${escapedTitle}</p><a class="btn primary" href="${escapeHtml(downloadHref)}">下载文件</a></div>`;
    }
  } else {
    const previewNonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(18)));
    const payloadJson = safeJsonForScript({
      nonce: previewNonce,
      html: params.contentText ?? "",
    });
    bodyHtml = `<div class="frame-wrap"><iframe id="preview-frame" src="/artifact-preview.html#${previewNonce}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${escapedTitle}"></iframe></div>`;
    scriptHtml = `<script nonce="${scriptNonce}">(function(){var p=${payloadJson};var f=document.getElementById("preview-frame");if(!f)return;var sent=false;function onReady(e){if(sent)return;if(!f.contentWindow||e.source!==f.contentWindow||e.origin!=="null")return;var d=e.data;if(!d||d.type!=="shiguang:artifact-preview-ready"||d.nonce!==p.nonce)return;sent=true;window.removeEventListener("message",onReady);f.contentWindow.postMessage({type:"shiguang:artifact-preview",nonce:p.nonce,html:p.html},"*");}window.addEventListener("message",onReady);})();</script>`;
  }

  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${scriptNonce}'`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "frame-src 'self'",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "media-src 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapedTitle}</title>
<style>
:root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
*{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%;background:#f7f8fa;color:#181a1f}
@media (prefers-color-scheme:dark){html,body{background:#121418;color:#edf0f5}}
.shell{max-width:960px;margin:0 auto;padding:16px}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 0 16px;flex-wrap:wrap}
.title-group{min-width:0}
h1{margin:0;font-size:18px;font-weight:500;line-height:1.4;word-break:break-word}
.meta{font-size:13px;font-weight:400;opacity:.68;margin-top:4px}
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.28);background:transparent;color:inherit;font-size:13px;font-weight:500;text-decoration:none;cursor:pointer}
.btn.primary{background:#181a1f;color:#fff;border-color:transparent}
@media (prefers-color-scheme:dark){.btn.primary{background:#edf0f5;color:#121418}}
.doc{white-space:pre-wrap;word-break:break-word;line-height:1.75;font-size:15px;padding:20px;border-radius:12px;background:#fff;border:1px solid rgba(128,128,128,.16)}
.code{margin:0;padding:16px;border-radius:12px;background:#fff;border:1px solid rgba(128,128,128,.16);overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.6}
.code-bar{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
.media-wrap{padding:12px;border-radius:12px;background:#fff;border:1px solid rgba(128,128,128,.16);text-align:center}
.media-wrap img{max-width:100%;height:auto;border-radius:6px;display:inline-block}
.file-box{padding:36px 20px;border-radius:12px;background:#fff;border:1px solid rgba(128,128,128,.16);text-align:center;display:flex;flex-direction:column;align-items:center;gap:14px}
.frame-wrap{border-radius:12px;overflow:hidden;border:1px solid rgba(128,128,128,.16);background:#fff;height:75vh;min-height:420px}
.frame-wrap iframe{width:100%;height:100%;border:0;display:block}
@media (prefers-color-scheme:dark){.doc,.code,.media-wrap,.file-box,.frame-wrap{background:#1b1f26;border-color:rgba(255,255,255,.1)}}
</style>
</head>
<body>
<div class="shell">
  <header class="head">
    <div class="title-group">
      <h1>${escapedTitle}</h1>
      <div class="meta">${escapedMeta}${params.type === "code" ? langLabel : ""}</div>
    </div>
    <a class="btn" href="${escapeHtml(downloadHref)}">下载</a>
  </header>
  <main>${bodyHtml}</main>
</div>
${scriptHtml}
</body>
</html>`;

  return { html, csp };
};

shareRoutes.get("/share", () => notFoundShare());

shareRoutes.get("/share/:token", async (c) => {
  try {
    const token = c.req.param("token");
    if (!SHARE_TOKEN_PATTERN.test(token)) return notFoundShare();
    const url = new URL(c.req.url);
    if (hasOverrideQueryParam(url)) return notFoundShare();

    const tokenHash = await sha256Hex(token);
    const shared = await getHub(c.env).resolvePublicArtifactShare(tokenHash);
    if (!shared) return notFoundShare();

    if (shared.r2_key) {
      const exists =
        typeof c.env.MEDIA.head === "function"
          ? await c.env.MEDIA.head(shared.r2_key)
          : await c.env.MEDIA.get(shared.r2_key);
      if (!exists) return notFoundShare();
    }

    const { html, csp } = renderShareHtml({
      token,
      bindingId: shared.binding_id,
      title: shared.title,
      version: shared.version,
      type: shared.type,
      mimeType: shared.mime_type,
      sizeBytes: shared.size_bytes,
      language: shared.language,
      contentText: shared.content_text,
      isSafeImage: shared.is_safe_image,
    });

    return new Response(html, {
      status: 200,
      headers: {
        ...SHARE_BASE_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": csp,
      },
    });
  } catch {
    return notFoundShare();
  }
});

shareRoutes.get("/share/:token/download/:binding_id", async (c) => {
  try {
    const token = c.req.param("token");
    const bindingId = c.req.param("binding_id");
    if (!SHARE_TOKEN_PATTERN.test(token) || !bindingId) return notFoundShare();
    const url = new URL(c.req.url);
    if (hasOverrideQueryParam(url)) return notFoundShare();

    const tokenHash = await sha256Hex(token);
    const shared = await getHub(c.env).resolvePublicArtifactShare(tokenHash);
    if (!shared || shared.binding_id !== bindingId) return notFoundShare();

    const wantInline = url.searchParams.get("inline") === "1";
    const filename = buildSafeArtifactFilename(shared.title, "artifact", shared.version);

    if (shared.r2_key) {
      const object = await c.env.MEDIA.get(shared.r2_key);
      if (!object) return notFoundShare();
      if (wantInline && shared.is_safe_image) {
        const bytes = new Uint8Array(await object.arrayBuffer());
        const verifiedBitmap = detectSafeBitmapMime(bytes);
        if (verifiedBitmap) {
          return new Response(bytes, {
            status: 200,
            headers: {
              ...SHARE_BASE_HEADERS,
              "content-type": verifiedBitmap,
              "content-disposition": "inline",
            },
          });
        }
        return new Response(bytes, {
          status: 200,
          headers: {
            ...SHARE_BASE_HEADERS,
            "content-type": "application/octet-stream",
            "content-disposition": buildAttachmentDisposition(filename),
          },
        });
      }
      const downloadMime = safeDownloadMime(shared.mime_type, shared.is_safe_image);
      return new Response(object.body, {
        status: 200,
        headers: {
          ...SHARE_BASE_HEADERS,
          "content-type": downloadMime,
          "content-disposition": buildAttachmentDisposition(filename),
        },
      });
    }

    const downloadMime = safeDownloadMime(shared.mime_type, false);
    const contentType =
      downloadMime.startsWith("text/") || downloadMime === "application/json"
        ? `${downloadMime}; charset=utf-8`
        : downloadMime;
    return new Response(shared.content_text ?? "", {
      status: 200,
      headers: {
        ...SHARE_BASE_HEADERS,
        "content-type": contentType,
        "content-disposition": buildAttachmentDisposition(filename),
      },
    });
  } catch {
    return notFoundShare();
  }
});

shareRoutes.all("/share/*", () => notFoundShare());
