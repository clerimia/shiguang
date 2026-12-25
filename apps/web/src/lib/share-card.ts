import type { StreamEntry, StreamThreadDetail } from "@shiguang/shared";
import { formatMomentDisplay, normalizeTagName } from "./stream-helpers";
import { formatDate, formatTime } from "./utils";

interface SharePalette {
  surface: string;
  card: string;
  heading: string;
  body: string;
  muted: string;
  warm: string;
  warmSoft: string;
  warmInk: string;
  brandSoft: string;
  info: string;
  successSoft: string;
  success: string;
  warningSoft: string;
  warning: string;
  secondary: string;
  border: string;
  waveStart: string;
  waveMid: string;
  waveEnd: string;
  fontSans: string;
}

const readPalette = (): SharePalette => {
  const styles =
    typeof window !== "undefined" ? window.getComputedStyle(document.documentElement) : null;
  const tok = (name: string, fallback: string) => styles?.getPropertyValue(name).trim() || fallback;
  return {
    surface: tok("--modal-surface", "rgb(247 247 247)"),
    card: tok("--bubble-assistant", "rgb(255 255 255)"),
    heading: tok("--heading", "rgb(43 42 49)"),
    body: tok("--foreground", "rgb(60 59 65)"),
    muted: tok("--muted-foreground", "rgb(92 91 99)"),
    warm: tok("--warm", "rgb(184 116 42)"),
    warmSoft: tok("--warm-soft", "rgb(241 227 207)"),
    warmInk: tok("--warm-ink", "rgb(122 76 23)"),
    brandSoft: tok("--brand-soft", "rgb(230 244 255)"),
    info: tok("--info", "rgb(0 104 201)"),
    successSoft: tok("--success-soft", "rgb(233 249 238)"),
    success: tok("--success", "rgb(31 138 87)"),
    warningSoft: tok("--warning-soft", "rgb(255 247 214)"),
    warning: tok("--warning", "rgb(154 106 28)"),
    secondary: tok("--secondary", "rgb(52 52 81 / 0.08)"),
    border: tok("--border-strong", "rgb(60 59 65 / 0.12)"),
    waveStart: "rgb(172 205 236)",
    waveMid: "rgb(231 235 244)",
    waveEnd: "rgb(255 221 185)",
    fontSans: tok(
      "--font-sans",
      '"Figtree Variable", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
    ),
  };
};

const tagColors = (tag: string, p: SharePalette): { bg: string; fg: string } => {
  const clean = normalizeTagName(tag);
  let hash = 0;
  for (let i = 0; i < clean.length; i += 1) hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  const options = [
    { bg: p.brandSoft, fg: p.info },
    { bg: p.successSoft, fg: p.success },
    { bg: p.warningSoft, fg: p.warning },
    { bg: p.warmSoft, fg: p.warmInk },
    { bg: p.secondary, fg: p.body },
  ];
  return options[hash % options.length] ?? options[0]!;
};

const roundRect = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) => {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
};

const wrapLines = (
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] => {
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (!rawLine) {
      if (out.length < maxLines) out.push("");
      continue;
    }
    let current = "";
    for (const ch of rawLine) {
      const next = current + ch;
      if (ctx.measureText(next).width > maxWidth && current.length > 0) {
        out.push(current);
        current = ch;
        if (out.length >= maxLines) return out;
      } else {
        current = next;
      }
    }
    if (current && out.length < maxLines) out.push(current);
    if (out.length >= maxLines) return out;
  }
  return out;
};

const loadSameOriginImage = async (url: string): Promise<HTMLImageElement | null> => {
  try {
    const resolved = new URL(url, window.location.origin);
    if (resolved.origin !== window.location.origin) return null;
    const response = await fetch(resolved.href, { credentials: "include" });
    if (!response.ok) return null;
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    return await new Promise<HTMLImageElement | null>((resolve) => {
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        resolve(null);
      };
      img.src = objectUrl;
    });
  } catch {
    return null;
  }
};

export interface ShareCardSource {
  entry?: StreamEntry | null;
  thread?: StreamThreadDetail | null;
}

export const renderShareCardBlob = async (source: ShareCardSource): Promise<Blob> => {
  if (typeof document === "undefined") {
    throw new Error("当前环境不支持生成卡片图");
  }
  const p = readPalette();
  const scale = 2;
  const width = 440;
  const pad = 28;
  const innerW = width - pad * 2;

  const isThread = Boolean(source.thread);
  const entry = source.entry ?? null;
  const thread = source.thread ?? null;
  const items = thread
    ? [...thread.items]
        .sort((a, b) => Date.parse(a.happened_at) - Date.parse(b.happened_at))
        .slice(0, 6)
    : entry
      ? [entry]
      : [];

  const primaryImageUrl = !isThread
    ? (entry?.attachments.find((att) => att.kind === "image" && att.url)?.url ??
      entry?.image_url ??
      null)
    : null;
  const img = primaryImageUrl ? await loadSameOriginImage(primaryImageUrl) : null;

  // Measure pass using a temporary canvas context
  const measureCanvas = document.createElement("canvas");
  measureCanvas.width = width;
  measureCanvas.height = 1200;
  const mctx = measureCanvas.getContext("2d");
  if (!mctx) throw new Error("无法创建画布上下文");

  let cursorY = 74;
  if (thread) {
    mctx.font = `500 18px ${p.fontSans}`;
    const titleLines = wrapLines(mctx, thread.thread.title, innerW, 2);
    cursorY += titleLines.length * 26 + 14;
    for (const item of items) {
      const display = formatMomentDisplay(item.content, item.tags);
      cursorY += 20;
      mctx.font = `400 14px ${p.fontSans}`;
      const bodyLines = wrapLines(
        mctx,
        [display.title, display.body].filter(Boolean).join("\n"),
        innerW - 22,
        3,
      );
      cursorY += Math.max(1, bodyLines.length) * 21 + 14;
    }
  } else if (entry) {
    const display = formatMomentDisplay(entry.content, entry.tags);
    if (display.title) {
      mctx.font = `500 19px ${p.fontSans}`;
      const tLines = wrapLines(mctx, display.title, innerW, 2);
      cursorY += tLines.length * 27 + 10;
    }
    if (display.body) {
      mctx.font = `400 15px ${p.fontSans}`;
      const bLines = wrapLines(mctx, display.body, innerW, 12);
      cursorY += bLines.length * 24 + 14;
    }
    if (img) {
      const imgH = Math.min(260, Math.round((img.height / Math.max(1, img.width)) * innerW));
      cursorY += imgH + 16;
    }
    if (entry.tags.length > 0) {
      cursorY += 32;
    }
  }

  const totalHeight = Math.max(260, Math.min(1400, cursorY + 76));
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = totalHeight * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建画布上下文");
  ctx.scale(scale, scale);

  // Outer card surface
  roundRect(ctx, 0, 0, width, totalHeight, 24);
  ctx.fillStyle = p.card;
  ctx.fill();

  // Bottom sky -> sunset wave accent
  ctx.save();
  roundRect(ctx, 0, 0, width, totalHeight, 24);
  ctx.clip();
  const grad = ctx.createLinearGradient(0, totalHeight - 80, width, totalHeight);
  grad.addColorStop(0, p.waveStart);
  grad.addColorStop(0.55, p.waveMid);
  grad.addColorStop(1, p.waveEnd);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(0, totalHeight - 52);
  ctx.bezierCurveTo(
    width * 0.28,
    totalHeight - 74,
    width * 0.68,
    totalHeight - 30,
    width,
    totalHeight - 58,
  );
  ctx.lineTo(width, totalHeight);
  ctx.lineTo(0, totalHeight);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Subtle card border
  roundRect(ctx, 0.5, 0.5, width - 1, totalHeight - 1, 24);
  ctx.strokeStyle = p.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Header brand dot + label + date
  ctx.fillStyle = p.warm;
  ctx.beginPath();
  ctx.arc(pad + 5, 34, 5, 0, Math.PI * 2);
  ctx.fill();

  ctx.font = `500 13px ${p.fontSans}`;
  ctx.fillStyle = p.heading;
  ctx.fillText("拾光", pad + 18, 39);

  if (entry && !thread) {
    const stamp = `${formatDate(entry.happened_at)} · ${formatTime(entry.happened_at)}`;
    ctx.font = `400 12px ${p.fontSans}`;
    ctx.fillStyle = p.muted;
    const sw = ctx.measureText(stamp).width;
    ctx.fillText(stamp, width - pad - sw, 39);
  } else if (thread) {
    const stamp = `${thread.items.length} 条记录`;
    ctx.font = `400 12px ${p.fontSans}`;
    ctx.fillStyle = p.muted;
    const sw = ctx.measureText(stamp).width;
    ctx.fillText(stamp, width - pad - sw, 39);
  }

  let y = 74;
  if (thread) {
    ctx.font = `500 18px ${p.fontSans}`;
    ctx.fillStyle = p.heading;
    for (const line of wrapLines(ctx, thread.thread.title, innerW, 2)) {
      ctx.fillText(line, pad, y);
      y += 26;
    }
    y += 10;

    items.forEach((item, idx) => {
      const display = formatMomentDisplay(item.content, item.tags);
      // Rail dot
      ctx.fillStyle = p.warm;
      ctx.beginPath();
      ctx.arc(pad + 4, y - 4, 4, 0, Math.PI * 2);
      ctx.fill();
      if (idx < items.length - 1) {
        ctx.fillStyle = p.warmSoft;
        ctx.fillRect(pad + 3.25, y + 3, 1.5, 48);
      }

      ctx.font = `500 11px ${p.fontSans}`;
      ctx.fillStyle = p.warm;
      ctx.fillText(`${formatDate(item.happened_at)} ${formatTime(item.happened_at)}`, pad + 20, y);
      y += 20;

      ctx.font = `400 14px ${p.fontSans}`;
      ctx.fillStyle = p.body;
      const lines = wrapLines(
        ctx,
        [display.title, display.body].filter(Boolean).join("\n"),
        innerW - 22,
        3,
      );
      for (const line of lines) {
        ctx.fillText(line, pad + 20, y);
        y += 21;
      }
      y += 14;
    });
  } else if (entry) {
    const display = formatMomentDisplay(entry.content, entry.tags);
    if (display.title) {
      ctx.font = `500 19px ${p.fontSans}`;
      ctx.fillStyle = p.heading;
      for (const line of wrapLines(ctx, display.title, innerW, 2)) {
        ctx.fillText(line, pad, y);
        y += 27;
      }
      y += 8;
    }
    if (display.body) {
      ctx.font = `400 15px ${p.fontSans}`;
      ctx.fillStyle = p.body;
      for (const line of wrapLines(ctx, display.body, innerW, 12)) {
        ctx.fillText(line, pad, y);
        y += 24;
      }
      y += 12;
    }
    if (img) {
      const imgH = Math.min(260, Math.round((img.height / Math.max(1, img.width)) * innerW));
      ctx.save();
      roundRect(ctx, pad, y, innerW, imgH, 14);
      ctx.clip();
      const ratio = Math.max(innerW / Math.max(1, img.width), imgH / Math.max(1, img.height));
      const dw = img.width * ratio;
      const dh = img.height * ratio;
      ctx.drawImage(img, pad + (innerW - dw) / 2, y + (imgH - dh) / 2, dw, dh);
      ctx.restore();
      y += imgH + 16;
    }
    if (entry.tags.length > 0) {
      let tx = pad;
      ctx.font = `400 12px ${p.fontSans}`;
      for (const raw of entry.tags) {
        const label = `#${normalizeTagName(raw)}`;
        const tw = ctx.measureText(label).width + 18;
        if (tx + tw > width - pad) break;
        const colors = tagColors(raw, p);
        roundRect(ctx, tx, y - 12, tw, 24, 12);
        ctx.fillStyle = colors.bg;
        ctx.fill();
        ctx.fillStyle = colors.fg;
        ctx.fillText(label, tx + 9, y + 4);
        tx += tw + 8;
      }
    }
  }

  // Footer
  ctx.font = `400 11px ${p.fontSans}`;
  ctx.fillStyle = p.muted;
  ctx.fillText("记录于拾光", pad, totalHeight - 20);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("生成图片失败"));
    }, "image/png");
  });
};

export const downloadBlob = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const copyBlobAsPng = async (blob: Blob): Promise<boolean> => {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== "function" ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
};
