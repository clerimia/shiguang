import type { StreamAttachment, StreamEntry, StreamThreadDetail } from "@shiguang/shared";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Mic,
  Printer,
  Share2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { mediaUrl } from "@/lib/api";
import { copyBlobAsPng, downloadBlob, renderShareCardBlob } from "@/lib/share-card";
import {
  fileExtensionBadge,
  formatMomentDisplay,
  formatShareText,
  normalizeTagName,
  tagToneClass,
} from "@/lib/stream-helpers";
import { cn, dayKey, formatDate, formatTime } from "@/lib/utils";

interface ShareAttachmentItem {
  id: string;
  att: StreamAttachment;
  label: string;
}

const attachmentIcon = (kind: StreamAttachment["kind"]) => {
  switch (kind) {
    case "image":
      return <ImageIcon size={13} className="shrink-0 text-info" aria-hidden="true" />;
    case "audio":
      return <Mic size={13} className="shrink-0 text-warm" aria-hidden="true" />;
    case "link":
      return <ExternalLink size={13} className="shrink-0 text-success" aria-hidden="true" />;
    case "file":
    default:
      return <FileText size={13} className="shrink-0 text-brand" aria-hidden="true" />;
  }
};

export function ShareMomentModal({
  open,
  entry,
  thread,
  onClose,
}: {
  open: boolean;
  entry?: StreamEntry | null;
  thread?: StreamThreadDetail | null;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [printing, setPrinting] = useState(false);

  const items = useMemo<StreamEntry[]>(() => {
    if (thread) {
      return [...thread.items].sort(
        (a, b) => Date.parse(a.happened_at) - Date.parse(b.happened_at),
      );
    }
    return entry ? [entry] : [];
  }, [entry, thread]);

  const attachments = useMemo<ShareAttachmentItem[]>(() => {
    const out: ShareAttachmentItem[] = [];
    for (const item of items) {
      for (const att of item.attachments) {
        out.push({
          id: att.id,
          att,
          label:
            att.filename ||
            att.title ||
            att.domain ||
            (att.kind === "image" ? "图片" : att.kind === "audio" ? "语音" : "附件"),
        });
      }
      if (item.attachments.every((a) => a.kind !== "image") && item.image_url) {
        out.push({
          id: `legacy_${item.id}`,
          att: {
            id: `legacy_${item.id}`,
            kind: "image",
            url: item.image_url,
            filename: "image.png",
            mime_type: "image/png",
            size_bytes: null,
            duration_ms: null,
            width: null,
            height: null,
            title: null,
            domain: null,
          },
          label: "图片",
        });
      }
    }
    return out;
  }, [items]);

  useEffect(() => {
    if (open) {
      setCheckedIds(new Set(attachments.map((item) => item.id)));
      setBusyAction(null);
    }
  }, [open, attachments]);

  useEffect(() => {
    if (!printing) return;
    const onAfterPrint = () => setPrinting(false);
    window.addEventListener("afterprint", onAfterPrint);
    const timer = window.setTimeout(() => {
      window.print();
      window.setTimeout(() => setPrinting(false), 600);
    }, 60);
    return () => {
      window.removeEventListener("afterprint", onAfterPrint);
      window.clearTimeout(timer);
    };
  }, [printing]);

  const toggleAttachment = (id: string) => {
    setCheckedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const singleEntry = !thread ? (entry ?? null) : null;
  const singleDisplay = singleEntry
    ? formatMomentDisplay(singleEntry.content, singleEntry.tags)
    : null;
  const primaryImage = singleEntry
    ? mediaUrl(
        singleEntry.attachments.find((att) => att.kind === "image" && att.url)?.url ??
          singleEntry.image_url,
      )
    : undefined;

  const canSystemShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";

  const dateStamp = singleEntry
    ? dayKey(singleEntry.happened_at)
    : thread?.thread.latest_happened_at
      ? dayKey(thread.thread.latest_happened_at)
      : dayKey(new Date().toISOString());
  const filename = `shiguang-moment-${dateStamp}.png`;

  const shareText = useMemo(
    () =>
      formatShareText({
        title: thread?.thread.title ?? null,
        entries: items,
      }),
    [thread, items],
  );

  const handleSavePng = async () => {
    setBusyAction("save");
    try {
      const blob = await renderShareCardBlob({ entry: singleEntry, thread: thread ?? null });
      downloadBlob(blob, filename);
      toast("已保存卡片图", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "生成卡片图失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyPng = async () => {
    setBusyAction("copy-img");
    try {
      const blob = await renderShareCardBlob({ entry: singleEntry, thread: thread ?? null });
      const ok = await copyBlobAsPng(blob);
      if (ok) {
        toast("已复制卡片图", "success");
      } else {
        downloadBlob(blob, filename);
        toast("浏览器不支持复制图片，已改为下载");
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : "复制图片失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyText = async () => {
    try {
      await navigator.clipboard.writeText(shareText);
      toast("已复制文字", "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  const handleSystemShare = async () => {
    if (!canSystemShare) return;
    setBusyAction("share");
    try {
      const cardBlob = await renderShareCardBlob({ entry: singleEntry, thread: thread ?? null });
      const shareFiles: File[] = [new File([cardBlob], filename, { type: "image/png" })];

      for (const item of attachments) {
        if (!checkedIds.has(item.id) || item.att.kind === "link" || !item.att.url) continue;
        try {
          const href = mediaUrl(item.att.url);
          if (!href) continue;
          const res = await fetch(href, { credentials: "include" });
          if (!res.ok) continue;
          const blob = await res.blob();
          shareFiles.push(
            new File([blob], item.att.filename || item.label, {
              type: item.att.mime_type || blob.type || "application/octet-stream",
            }),
          );
        } catch {
          // Skip attachment that cannot be fetched cleanly.
        }
      }

      const payload: ShareData = {
        title: thread?.thread.title || singleDisplay?.title || "拾光记录",
        text: shareText,
      };
      if (
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files: shareFiles })
      ) {
        await navigator.share({ ...payload, files: shareFiles });
      } else {
        await navigator.share(payload);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      toast("分享失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const printNode =
    printing && typeof document !== "undefined"
      ? createPortal(
          <div className="stream-print-root space-y-5">
            <div className="flex items-center justify-between border-b border-border pb-3">
              <div className="flex items-center gap-2">
                <span className="size-2.5 rounded-full bg-warm" />
                <span className="text-base font-medium text-heading">
                  {thread?.thread.title || "拾光记录"}
                </span>
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                {items.length} 条 · 记录于拾光
              </span>
            </div>
            {items.map((item) => {
              const display = formatMomentDisplay(item.content, item.tags);
              return (
                <article key={item.id} className="space-y-2 border-b border-border pb-4">
                  <div className="text-xs font-medium text-warm tabular-nums">
                    {formatDate(item.happened_at)} {formatTime(item.happened_at)}
                  </div>
                  {display.title && (
                    <h2 className="text-base font-medium text-heading">{display.title}</h2>
                  )}
                  {display.body && (
                    <p className="text-sm leading-6 whitespace-pre-wrap text-foreground">
                      {display.body}
                    </p>
                  )}
                  {item.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {item.tags.map((t) => (
                        <span
                          key={t}
                          className={cn(
                            "rounded-full px-2 py-0.5 text-xs",
                            tagToneClass(t),
                          )}
                        >
                          #{normalizeTagName(t)}
                        </span>
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <Dialog open={open && items.length > 0} onOpenChange={(next) => !next && onClose()}>
        <DialogContent className="max-h-[90dvh] max-w-[460px] gap-4 overflow-y-auto bg-modal-surface p-5">
          <DialogHeader>
            <DialogTitle className="text-[16px]">
              {thread ? "分享线索" : "分享记录"}
            </DialogTitle>
          </DialogHeader>

          {/* Moment / Thread Card Preview */}
          <div className="overflow-hidden rounded-[22px] bg-white shadow-soft">
            <div className="space-y-3 px-5 pt-5 pb-4">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-warm" aria-hidden="true" />
                  <span className="font-medium text-heading">拾光</span>
                </div>
                <span className="text-muted-foreground tabular-nums">
                  {thread
                    ? `${items.length} 条记录`
                    : singleEntry
                      ? `${formatDate(singleEntry.happened_at)} · ${formatTime(singleEntry.happened_at)}`
                      : ""}
                </span>
              </div>

              {thread ? (
                <div className="space-y-3">
                  <h3 className="text-[16px] font-medium text-heading">{thread.thread.title}</h3>
                  <div className="space-y-2.5">
                    {items.slice(0, 4).map((item, idx) => {
                      const display = formatMomentDisplay(item.content, item.tags);
                      return (
                        <div key={item.id} className="relative flex gap-2.5">
                          <div className="flex w-2.5 shrink-0 flex-col items-center">
                            <span className="mt-1.5 size-2 rounded-full bg-warm" />
                            {idx < Math.min(items.length, 4) - 1 && (
                              <span className="mt-1 w-[1.5px] flex-1 bg-warm/25" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1 space-y-0.5 pb-1">
                            <div className="text-[11px] font-medium text-warm tabular-nums">
                              {formatDate(item.happened_at)} {formatTime(item.happened_at)}
                            </div>
                            {display.title && (
                              <p className="text-[13px] font-medium text-heading">
                                {display.title}
                              </p>
                            )}
                            {display.body && (
                              <p className="line-clamp-2 text-[12.5px] leading-[18px] text-foreground/85">
                                {display.body}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {items.length > 4 && (
                      <p className="pl-5 text-[11px] text-muted-foreground tabular-nums">
                        还有 {items.length - 4} 条记录
                      </p>
                    )}
                  </div>
                </div>
              ) : (
                singleEntry && (
                  <div className="space-y-2.5">
                    {singleDisplay?.title && (
                      <h3 className="text-[16px] font-medium text-heading">
                        {singleDisplay.title}
                      </h3>
                    )}
                    {singleDisplay?.body && (
                      <p className="line-clamp-6 text-[13.5px] leading-[21px] whitespace-pre-wrap text-foreground/90">
                        {singleDisplay.body}
                      </p>
                    )}
                    {primaryImage && (
                      <div className="overflow-hidden rounded-xl bg-muted">
                        <img
                          src={primaryImage}
                          alt="分享预览图"
                          className="max-h-48 w-full object-cover"
                        />
                      </div>
                    )}
                    {singleEntry.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {singleEntry.tags.map((raw) => {
                          const tag = normalizeTagName(raw);
                          if (!tag) return null;
                          return (
                            <span
                              key={tag}
                              className={cn(
                                "rounded-full px-2.5 py-0.5 text-[11px]",
                                tagToneClass(tag),
                              )}
                            >
                              #{tag}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )
              )}
            </div>

            {/* Sky -> Sunset bottom wave accent */}
            <div className="today-panel flex h-11 items-end rounded-none px-5 pb-2.5">
              <span className="text-[11px] text-muted-foreground">记录于拾光</span>
            </div>
          </div>

          {/* Optional attachments checklist */}
          {attachments.length > 0 && (
            <div className="space-y-1.5">
              <div className="px-1 text-xs font-medium text-muted-foreground">附件</div>
              <div className="space-y-1">
                {attachments.map((item) => {
                  const checked = checkedIds.has(item.id);
                  const href = item.att.kind === "link" ? item.att.url : mediaUrl(item.att.url);
                  return (
                    <div
                      key={item.id}
                      className="flex items-center gap-2 rounded-xl bg-white px-3 py-2 text-xs"
                    >
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        aria-label={`包含附件 ${item.label}`}
                        onClick={() => toggleAttachment(item.id)}
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                          checked
                            ? "border-brand bg-brand text-brand-foreground"
                            : "border-border-strong text-transparent",
                        )}
                      >
                        <Check size={10} />
                      </button>
                      {attachmentIcon(item.att.kind)}
                      {item.att.kind === "file" && (
                        <span className="shrink-0 text-[11px] font-medium text-brand">
                          {fileExtensionBadge(item.att.filename)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-heading">{item.label}</span>
                      {href && (
                        <a
                          href={href}
                          target="_blank"
                          rel="noreferrer"
                          download={item.att.kind !== "link" ? (item.att.filename ?? true) : undefined}
                          aria-label={`下载 ${item.label}`}
                          className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading"
                        >
                          <Download size={12} />
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* One-tap distribution actions */}
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="default"
              size="sm"
              className="h-9"
              disabled={busyAction !== null}
              onClick={() => void handleSavePng()}
            >
              {busyAction === "save" ? <Spinner className="size-3.5" /> : <Download size={14} />}
              保存卡片图
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="h-9 bg-white"
              disabled={busyAction !== null}
              onClick={() => void handleCopyPng()}
            >
              {busyAction === "copy-img" ? <Spinner className="size-3.5" /> : <ImageIcon size={14} />}
              复制卡片图
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="h-9 bg-white"
              onClick={() => void handleCopyText()}
            >
              <Copy size={14} /> 复制文字
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="h-9 bg-white"
              onClick={() => setPrinting(true)}
            >
              <Printer size={14} /> 导出 PDF
            </Button>
            {canSystemShare && (
              <Button
                variant="brand"
                size="sm"
                className="col-span-2 h-9"
                disabled={busyAction !== null}
                onClick={() => void handleSystemShare()}
              >
                {busyAction === "share" ? <Spinner className="size-3.5" /> : <Share2 size={14} />}
                系统分享
              </Button>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {printNode}
    </>
  );
}
