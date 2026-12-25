import type { StreamEntry, StreamThreadDetail } from "@shiguang/shared";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, FileText, Plus, Share2, Sparkles, X } from "lucide-react";
import { VoicePlayer } from "@/components/stream/VoicePlayer";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api, mediaUrl } from "@/lib/api";
import {
  extractDomain,
  fileExtensionBadge,
  normalizeTagName,
  tagToneClass,
} from "@/lib/stream-helpers";
import { cn, formatDate, formatTime } from "@/lib/utils";
import { StyledContent } from "./StyledContent";

export function ThreadDrawer({
  threadId,
  onClose,
  onAppend,
  onHandoffThread,
  onShareThread,
  onOpenMoment,
}: {
  threadId: string;
  onClose: () => void;
  onAppend: (threadId: string) => void;
  onHandoffThread: (threadId: string, title: string, preview: string) => void;
  onShareThread: (detail: StreamThreadDetail) => void;
  onOpenMoment: (entry: StreamEntry) => void;
}) {
  const detail = useQuery({
    queryKey: ["stream-thread", threadId],
    queryFn: () => api.streamThreadDetail(threadId),
  });

  const sortedItems = [...(detail.data?.items ?? [])].sort(
    (a, b) => Date.parse(a.happened_at) - Date.parse(b.happened_at),
  );

  return (
    <Sheet open side="right" onOpenChange={(next) => !next && onClose()}>
      <SheetContent showCloseButton={false} className="gap-0 bg-modal-surface p-0">
        <SheetHeader className="flex-row items-center justify-between gap-2 border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-full bg-warm" aria-hidden="true" />
            <SheetTitle className="truncate text-[16px]">
              {detail.data?.thread.title ?? "线索"}
            </SheetTitle>
            {detail.data && (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {sortedItems.length} 条
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {detail.data && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="分享线索"
                onClick={() => onShareThread(detail.data)}
              >
                <Share2 size={15} />
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="关闭" onClick={onClose}>
              <X size={16} />
            </Button>
          </div>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {detail.isPending && (
            <div className="flex justify-center py-14">
              <Spinner className="text-muted-foreground/50" />
            </div>
          )}

          {detail.isError && (
            <p className="py-12 text-center text-sm text-destructive">这条线索已删除</p>
          )}

          {detail.data && sortedItems.length === 0 && (
            <p className="py-12 text-center text-sm text-muted-foreground">暂无记录</p>
          )}

          {sortedItems.length > 0 && (
            <div>
              {sortedItems.map((entry, idx) => {
                const isLast = idx === sortedItems.length - 1;
                const images = entry.attachments.filter((att) => att.kind === "image" && att.url);
                const legacyImage = images.length === 0 && entry.image_url ? entry.image_url : null;
                const files = entry.attachments.filter((att) => att.kind === "file");
                const links = entry.attachments.filter((att) => att.kind === "link");
                const audios = entry.attachments.filter((att) => att.kind === "audio" && att.url);

                return (
                  <div key={entry.id} className="relative flex gap-3">
                    <div
                      className="relative flex w-3 shrink-0 flex-col items-center"
                      aria-hidden="true"
                    >
                      <span className="relative z-10 mt-1.5 size-2.5 shrink-0 rounded-full bg-warm ring-[3px] ring-modal-surface" />
                      {!isLast && <span className="mt-1 w-[1.5px] flex-1 bg-warm/25" />}
                    </div>

                    <article
                      onClick={() => onOpenMoment(entry)}
                      className="mb-4 min-w-0 flex-1 cursor-pointer rounded-2xl bg-white px-3.5 py-3 shadow-soft transition-colors hover:bg-white/85"
                    >
                      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                        <span className="font-medium text-warm">
                          {formatDate(entry.happened_at)}
                        </span>
                        <span className="text-muted-foreground">
                          {formatTime(entry.happened_at)}
                        </span>
                      </div>

                      {entry.content && (
                        <p className="text-[13.5px] leading-[20px] break-words whitespace-pre-wrap text-heading">
                          <StyledContent text={entry.content} />
                        </p>
                      )}

                      {(images.length > 0 || legacyImage) && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {images.map((img) => {
                            const src = mediaUrl(img.url);
                            if (!src) return null;
                            return (
                              <img
                                key={img.id}
                                src={src}
                                alt={img.filename || "图片"}
                                className="size-16 rounded-xl object-cover"
                              />
                            );
                          })}
                          {legacyImage && (
                            <img
                              src={mediaUrl(legacyImage)}
                              alt="图片"
                              className="size-16 rounded-xl object-cover"
                            />
                          )}
                        </div>
                      )}

                      {files.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {files.map((file) => {
                            const href = mediaUrl(file.url);
                            return href ? (
                              <a
                                key={file.id}
                                href={href}
                                target="_blank"
                                rel="noreferrer"
                                onClick={(event) => event.stopPropagation()}
                                className="inline-flex max-w-full items-center gap-1.5 rounded-xl bg-muted px-2.5 py-1 text-xs"
                              >
                                <FileText size={12} className="shrink-0 text-brand" />
                                <span className="shrink-0 text-[11px] font-medium text-brand">
                                  {fileExtensionBadge(file.filename)}
                                </span>
                                <span className="truncate text-heading">
                                  {file.filename || "文件"}
                                </span>
                              </a>
                            ) : null;
                          })}
                        </div>
                      )}

                      {links.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {links.map((link) => {
                            const href = link.url ?? undefined;
                            const label =
                              link.title || link.domain || (href ? extractDomain(href) : "链接");
                            return href ? (
                              <a
                                key={link.id}
                                href={href}
                                target="_blank"
                                rel="noreferrer"
                                onClick={(event) => event.stopPropagation()}
                                className="inline-flex max-w-full items-center gap-1.5 rounded-xl bg-muted px-2.5 py-1 text-xs"
                              >
                                <ExternalLink
                                  size={12}
                                  className="shrink-0 text-muted-foreground"
                                />
                                <span className="truncate text-heading">{label}</span>
                              </a>
                            ) : null;
                          })}
                        </div>
                      )}

                      {audios.length > 0 && (
                        <div className="mt-2 space-y-1.5">
                          {audios.map((audio) => {
                            const src = mediaUrl(audio.url);
                            if (!src) return null;
                            return (
                              <VoicePlayer
                                key={audio.id}
                                src={src}
                                durationMs={audio.duration_ms}
                                seed={audio.id}
                                compact
                              />
                            );
                          })}
                        </div>
                      )}

                      {entry.tags.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {entry.tags.map((raw) => {
                            const tag = normalizeTagName(raw);
                            if (!tag) return null;
                            return (
                              <span
                                key={tag}
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[11px]",
                                  tagToneClass(tag),
                                )}
                              >
                                #{tag}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </article>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 border-t border-border px-5 py-3.5">
          <Button variant="default" size="sm" className="flex-1" onClick={() => onAppend(threadId)}>
            <Plus size={14} /> 追记到这条线索
          </Button>
          {detail.data && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                onHandoffThread(
                  detail.data.thread.id,
                  detail.data.thread.title,
                  detail.data.thread.title,
                )
              }
            >
              <Sparkles size={13} /> 整条聊聊
            </Button>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
