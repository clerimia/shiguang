import { extractDomain, isSafeExternalUrl } from "../lib/url";

export { extractDomain, isSafeExternalUrl };

const MAX_HTML_BYTES = 128 * 1024;
const FETCH_TIMEOUT_MS = 3_000;
const MAX_REDIRECTS = 2;
const MAX_TITLE_LENGTH = 160;

export function decodeHtmlEntities(input: string): string {
  return input
    .replaceAll(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replaceAll(/&#(\d+);/g, (_, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&nbsp;", " ");
}

function cleanTitle(raw: string | undefined): string | null {
  if (!raw) return null;
  const decoded = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  if (!decoded) return null;
  return decoded.length > MAX_TITLE_LENGTH ? `${decoded.slice(0, MAX_TITLE_LENGTH - 1)}…` : decoded;
}

export function extractHtmlTitle(html: string): string | null {
  const ogMeta =
    /<meta\b[^>]*\b(?:property|name)\s*=\s*["'](?:og:title|twitter:title)["'][^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>/i.exec(
      html,
    ) ??
    /<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\b(?:property|name)\s*=\s*["'](?:og:title|twitter:title)["'][^>]*>/i.exec(
      html,
    );
  if (ogMeta?.[1]) {
    const cleaned = cleanTitle(ogMeta[1]);
    if (cleaned) return cleaned;
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch?.[1]) {
    return cleanTitle(titleMatch[1].replace(/<[^>]+>/g, ""));
  }
  return null;
}

async function readBoundedText(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = limit - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(merged);
}

export async function fetchLinkTitle(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ title: string | null; domain: string | null }> {
  let current = isSafeExternalUrl(rawUrl);
  if (!current) return { title: null, domain: extractDomain(rawUrl) };

  const domain = extractDomain(current.toString());
  try {
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await fetchImpl(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "user-agent": "ShiGuangLinkPreview/1.0",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location || redirects === MAX_REDIRECTS) {
          return { title: null, domain };
        }
        let resolved: string;
        try {
          resolved = new URL(location, current).toString();
        } catch {
          return { title: null, domain };
        }
        const safeNext = isSafeExternalUrl(resolved);
        if (!safeNext) return { title: null, domain };
        current = safeNext;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { title: null, domain };
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
        await response.body?.cancel().catch(() => {});
        return { title: null, domain };
      }

      const html = await readBoundedText(response.body, MAX_HTML_BYTES);
      return { title: extractHtmlTitle(html), domain };
    }
  } catch {
    return { title: null, domain };
  }
  return { title: null, domain };
}
