export const newId = (prefix: string): string =>
  `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

export const toIso = (ms: number | null | undefined): string | null =>
  ms === null || ms === undefined ? null : new Date(ms).toISOString();

export const fromIso = (iso: string): number => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO timestamp: ${iso}`);
  return ms;
};

/**
 * FTS5 trigram tokenizer needs at least three characters. Short queries fall
 * back to a LIKE scan in the stream and memory repositories.
 */
export const isFtsQueryUsable = (query: string): boolean => {
  const compact = query.replaceAll(/\s+/g, "");
  return compact.length >= 3;
};

export const ftsPhrase = (query: string): string =>
  `"${query
    .replaceAll('"', '""')
    .replaceAll(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()}"`;

export const SAFE_BITMAP_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export type SafeBitmapMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export const normalizeMime = (rawMimeType: string): string =>
  (rawMimeType.split(";", 1)[0] ?? "").trim().toLowerCase();

export const isSafeBitmapMime = (rawMimeType: string): boolean =>
  SAFE_BITMAP_MIMES.has(normalizeMime(rawMimeType));
