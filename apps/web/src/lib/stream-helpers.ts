import type { StreamAttachment, StreamAttachmentInput } from "@shiguang/shared";
import { dayKey } from "./utils";

const HASHTAG_REGEX =
  /(?:^|[\s\u3000(（[【,，。!！?？;；:：])#([^\s#\u3000,，。!！?？;；:：()（）[\]【】]{1,40})/g;

export const normalizeTagName = (raw: string): string =>
  raw.trim().replace(/^#+/, "").trim().slice(0, 40);

export const extractHashtags = (text: string): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const match of text.matchAll(HASHTAG_REGEX)) {
    const tag = normalizeTagName(match[1] ?? "");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
};

export const formatDurationMs = (ms: number | null | undefined): string => {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "0:00";
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
};

export const formatShortMonthDay = (iso: string | null | undefined): string => {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getMonth() + 1}/${date.getDate()}`;
};

export const toLocalDateInput = (iso: string): string => dayKey(iso);

export const toLocalTimeInput = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "00:00";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

export const combineLocalDateTime = (dateStr: string, timeStr: string): string => {
  const [year, month, day] = dateStr.split("-").map(Number);
  const [hour, minute] = timeStr.split(":").map(Number);
  if (!year || !month || !day) return new Date().toISOString();
  const date = new Date(year, month - 1, day, hour ?? 0, minute ?? 0, 0, 0);
  if (Number.isNaN(date.getTime())) return new Date().toISOString();
  return date.toISOString();
};

export const dayHeaderWithDate = (key: string): string => {
  const [year, month, day] = key.split("-").map(Number);
  const md = `${month ?? 1}月${day ?? 1}日`;
  const today = dayKey(new Date().toISOString());
  const yesterday = dayKey(new Date(Date.now() - 86_400_000).toISOString());
  if (key === today) return `今天 · ${md}`;
  if (key === yesterday) return `昨天 · ${md}`;
  const currentYear = new Date().getFullYear();
  if (year && year !== currentYear) return `${year}年${md}`;
  return md;
};

export const groupByHappenedDay = <T extends { happened_at: string }>(
  items: T[],
): Array<{ key: string; label: string; items: T[] }> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = dayKey(item.happened_at);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return [...groups.entries()].map(([key, list]) => ({
    key,
    label: dayHeaderWithDate(key),
    items: list,
  }));
};

const TAG_TONES = [
  "bg-brand-soft text-info",
  "bg-success-soft text-success",
  "bg-warning-soft text-warning",
  "bg-warm-soft text-warm-ink",
  "bg-secondary text-foreground",
] as const;

export const tagToneClass = (tag: string): string => {
  const clean = normalizeTagName(tag);
  let hash = 0;
  for (let i = 0; i < clean.length; i += 1) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  return TAG_TONES[hash % TAG_TONES.length] ?? TAG_TONES[0];
};

export const isSafeHttpUrl = (raw: string): boolean => {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

export const extractDomain = (raw: string): string => {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return raw;
  }
};

export const isImageFile = (file: File): boolean => /^image\/(png|jpeg|webp|gif)$/i.test(file.type);

export const compressImageIfNeeded = async (file: File): Promise<File> => {
  const TWO_MB = 2 * 1024 * 1024;
  if (!file.type.match(/^image\/(jpeg|png)$/i) || file.size <= TWO_MB) {
    return file;
  }
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") {
    return file;
  }
  try {
    const bitmap = await createImageBitmap(file);
    const maxEdge = 2048;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const outputType = file.type === "image/png" && scale === 1 ? "image/png" : "image/jpeg";
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, outputType, 0.85),
    );
    if (!blob || blob.size >= file.size) return file;
    const nextName = outputType === "image/jpeg" ? file.name.replace(/\.png$/i, ".jpg") : file.name;
    return new File([blob], nextName, { type: outputType, lastModified: file.lastModified });
  } catch {
    return file;
  }
};

export const r2KeyFromMediaUrl = (url: string | null | undefined): string | null => {
  if (!url) return null;
  const prefix = "/api/media/";
  if (!url.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(url.slice(prefix.length));
  } catch {
    return url.slice(prefix.length);
  }
};

export const attachmentToInput = (att: StreamAttachment): StreamAttachmentInput | null => {
  if (att.kind === "link") {
    if (!att.url) return null;
    return {
      kind: "link",
      url: att.url,
      ...(att.title ? { title: att.title } : {}),
    };
  }
  const r2Key = r2KeyFromMediaUrl(att.url);
  if (!r2Key) return null;
  return {
    kind: att.kind,
    r2_key: r2Key,
    ...(att.filename ? { filename: att.filename } : {}),
    ...(att.mime_type ? { mime_type: att.mime_type } : {}),
    ...(att.size_bytes !== null ? { size_bytes: att.size_bytes } : {}),
    ...(att.duration_ms !== null ? { duration_ms: att.duration_ms } : {}),
    ...(att.width !== null ? { width: att.width } : {}),
    ...(att.height !== null ? { height: att.height } : {}),
  };
};

export const entryPreviewText = (entry: {
  content: string;
  attachments?: Array<{ kind: string; filename?: string | null; title?: string | null }>;
  image_url?: string | null;
}): string => {
  const text = entry.content.trim();
  if (text) return text;
  const first = entry.attachments?.[0];
  if (first) {
    if (first.kind === "image") return "图片记录";
    if (first.kind === "audio") return "语音记录";
    if (first.kind === "file") return first.filename || "文件记录";
    if (first.kind === "link") return first.title || "链接记录";
  }
  if (entry.image_url) return "图片记录";
  return "拾光记录";
};

export const fileExtensionBadge = (filename: string | null | undefined): string => {
  if (!filename) return "FILE";
  const parts = filename.split(".");
  if (parts.length < 2) return "FILE";
  return (parts.at(-1) ?? "FILE").toUpperCase().slice(0, 4);
};

const TRAILING_TAG_LINE_RE =
  /(?:^|[\s\u3000]+)#([^\s#\u3000,，。!！?？;；:：()（）[\]【】]{1,40})/g;

export interface MomentDisplayParts {
  title: string | null;
  body: string;
}

export const formatMomentDisplay = (content: string, tags: string[]): MomentDisplayParts => {
  const normalizedTags = new Set(
    tags.map((t) => normalizeTagName(t).toLowerCase()).filter(Boolean),
  );
  let cleaned = content.replace(/\r\n/g, "\n");

  if (normalizedTags.size > 0) {
    const lines = cleaned.split("\n");
    const strippedLines = lines.map((line) => {
      let next = line;
      while (next.trim().length > 0) {
        const match = next.match(
          /^(.*?)((?:^|[\s\u3000]+)#([^\s#\u3000,，。!！?？;；:：()（）[\]【】]{1,40}))[\s\u3000]*$/,
        );
        if (!match) break;
        const tagName = normalizeTagName(match[3] ?? "").toLowerCase();
        if (!normalizedTags.has(tagName)) break;
        next = match[1] ?? "";
      }
      return next.trimEnd();
    });
    // Trim trailing empty lines introduced by stripping tag-only lines.
    while (strippedLines.length > 0 && strippedLines.at(-1)?.trim() === "") {
      strippedLines.pop();
    }
    cleaned = strippedLines.join("\n").trim();
    // Unused regex guard kept minimal via inline pattern above.
    void TRAILING_TAG_LINE_RE;
  } else {
    cleaned = cleaned.trim();
  }

  if (!cleaned) return { title: null, body: "" };

  const nonEmptyLines = cleaned.split("\n");
  if (nonEmptyLines.length >= 2) {
    const first = (nonEmptyLines[0] ?? "").trim();
    const rest = nonEmptyLines.slice(1).join("\n").trim();
    if (first.length > 0 && first.length <= 30 && rest.length > 0) {
      return { title: first, body: rest };
    }
  }
  return { title: null, body: cleaned };
};

export const formatShortDayRailLabel = (key: string): string => {
  const today = dayKey(new Date().toISOString());
  const yesterday = dayKey(new Date(Date.now() - 86_400_000).toISOString());
  if (key === today) return "今天";
  if (key === yesterday) return "昨天";
  const [, month, day] = key.split("-").map(Number);
  return `${month ?? 1}/${day ?? 1}`;
};

export const formatShareText = (payload: {
  title?: string | null;
  entries: Array<{
    happened_at: string;
    content: string;
    tags: string[];
    attachments: Array<{
      kind: string;
      filename?: string | null;
      title?: string | null;
      url?: string | null;
    }>;
  }>;
}): string => {
  const blocks: string[] = [];
  if (payload.title) {
    blocks.push(`# ${payload.title}`);
  }
  for (const entry of payload.entries) {
    const parts: string[] = [];
    const date = new Date(entry.happened_at);
    const stamp = Number.isNaN(date.getTime())
      ? entry.happened_at
      : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    parts.push(stamp);
    const display = formatMomentDisplay(entry.content, entry.tags);
    if (display.title) parts.push(display.title);
    if (display.body) parts.push(display.body);
    for (const att of entry.attachments) {
      if (att.kind === "link" && att.url) {
        parts.push(`- ${att.title ? `${att.title}: ` : ""}${att.url}`);
      } else if (att.kind === "file" && att.filename) {
        parts.push(`- [文件] ${att.filename}`);
      } else if (att.kind === "audio") {
        parts.push(`- [语音]`);
      } else if (att.kind === "image") {
        parts.push(`- [图片]${att.filename ? ` ${att.filename}` : ""}`);
      }
    }
    if (entry.tags.length > 0) {
      parts.push(entry.tags.map((t) => `#${normalizeTagName(t)}`).join(" "));
    }
    blocks.push(parts.join("\n"));
  }
  blocks.push("— 记录于拾光");
  return blocks.join("\n\n");
};
