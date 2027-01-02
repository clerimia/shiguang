import { ApiError } from "./api-error";

export const truncate = (value: string, limit: number): string => {
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1))}…`;
};

export const firstLine = (value: string): string => {
  const line = value
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  return line ?? "";
};

export const markdownTitle = (content: string, fallback: string): string => {
  const heading = content.split("\n").find((line) => line.trim().startsWith("# "));
  return heading ? heading.replace(/^#\s+/, "").trim() : fallback;
};

/** Crude but dependency-free HTML → readable text for Tier 0 page reads. */
export const htmlToText = (html: string): string =>
  html
    .replaceAll(/<script[\s\S]*?<\/script>/gi, " ")
    .replaceAll(/<style[\s\S]*?<\/style>/gi, " ")
    .replaceAll(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/&nbsp;/g, " ")
    .replaceAll(/&amp;/g, "&")
    .replaceAll(/&lt;/g, "<")
    .replaceAll(/&gt;/g, ">")
    .replaceAll(/&quot;/g, '"')
    .replaceAll(/&#39;/g, "'")
    .replaceAll(/[ \t]+/g, " ")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();

export const safeMemoryPath = (path: string): string => {
  const normalized = path.trim().replaceAll("\\", "/");
  if (
    !normalized.endsWith(".md") ||
    normalized.startsWith("/") ||
    normalized.includes("..") ||
    !/^[\p{L}\p{N}_\-./]+\.md$/u.test(normalized)
  ) {
    throw new ApiError(400, "BAD_MEMORY_PATH", "非法的记忆文件路径");
  }
  return normalized;
};

export const parseBoolean = (value: string | undefined, fallback = false): boolean => {
  if (value === undefined) return fallback;
  return value === "1" || value.toLowerCase() === "true";
};
