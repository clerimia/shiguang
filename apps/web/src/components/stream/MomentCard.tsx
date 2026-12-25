import type { StreamEntry } from "@shiguang/shared";
import {
  Check,
  ExternalLink,
  MoreVertical,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Share2,
  Sparkles,
  SquareCheck,
  Trash2,
} from "lucide-react";
import { StreamSelectionCheck } from "@/components/StreamSelection";
import { StyledContent } from "@/components/stream/StyledContent";
import { VoicePlayer } from "@/components/stream/VoicePlayer";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { mediaUrl } from "@/lib/api";
import {
  extractDomain,
  fileExtensionBadge,
  formatMomentDisplay,
  normalizeTagName,
  tagToneClass,
} from "@/lib/stream-helpers";
import { cn, formatTime } from "@/lib/utils";

export function MomentCard({
  entry,
  isLastInFeed,
  isSelected,
  isOffline = false,
  offlineError,
  onOpenDetail,
  onOpenThread,
  onTagClick,
  onHandoff,
  onShare,
  onTogglePin,
  onRequestSelect,
  onDelete,
  onRetryOffline,
  onDiscardOffline,
}: {
  entry: StreamEntry;
  isLastInFeed: boolean;
  isSelected: boolean;
  isOffline?: boolean;
  offlineError?: string;
  onOpenDetail: (entry: StreamEntry) => void;
  onOpenThread: (threadId: string) => void;
  onTagClick: (tag: string) => void;
  onHandoff: (entry: StreamEntry) => void;
  onShare: (entry: StreamEntry) => void;
  onTogglePin: (entry: StreamEntry) => void;
  onRequestSelect: (id: string) => void;
  onDelete: (entry: StreamEntry) => void;
  onRetryOffline?: () => void;
  onDiscardOffline?: () => void;
}) {
  const images = entry.attachments.filter((att) => att.kind === "image" && Boolean(att.url));
  const legacyImage = images.length === 0 && entry.image_url ? entry.image_url : null;
  const thumbUrl = mediaUrl(images[0]?.url ?? legacyImage);
  const extraImages = Math.max(0, images.length - 1);

  const files = entry.attachments.filter((att) => att.kind === "file");
  const primaryFile = !thumbUrl ? (files[0] ?? null) : null;
  const primaryFileHref = primaryFile ? mediaUrl(primaryFile.url) : undefined;
  const links = entry.attachments.filter((att) => att.kind === "link");
  const audios = entry.attachments.filter((att) => att.kind === "audio" && Boolean(att.url));

  const display = formatMomentDisplay(entry.content, entry.tags);
  const isClickable = !isOffline;

  return (
    <div className="relative flex gap-2.5">
      {/* Continuous vertical timeline rail */}
      <div className="relative flex w-3 shrink-0 flex-col items-center" aria-hidden="true">
        <span className="w-[1.5px] h-4 bg-warm/30" />
        <span
          className={cn(
            "relative z-10 size-2.5 shrink-0 rounded-full ring-[3px] ring-white/60",
            isOffline ? "bg-warning" : "bg-warm",
          )}
        />
        {!isLastInFeed && <span className="w-[1.5px] flex-1 bg-warm/30" />}
      </div>

      {/* 3-column Chrono card (single-layer .today-card) */}
      <article
        onClick={isClickable ? () => onOpenDetail(entry) : undefined}
        className={cn(
          "today-card group relative mb-2.5 flex min-w-0 flex-1 items-stretch gap-2.5 rounded-[18px] py-3 pr-2 pl-3.5 transition-colors",
          isClickable && "cursor-pointer hover:bg-white/95",
          isSelected && "ring-2 ring-brand",
          isOffline && "opacity-90",
        )}
      >
        {/* Column 1: Time, auto title+body, inline voice/link, tags & thread */}
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-1.5">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="font-medium text-warm tabular-nums">
                {formatTime(entry.happened_at)}
              </span>

              {entry.pinned && (
                <Pin size={11} className="shrink-0 text-warm" aria-label="已置顶" />
              )}

              {isOffline && (
                <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-1.5 py-0.5 text-[11px] leading-none text-warning">
                  <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
                  {offlineError ? "同步失败" : "待同步"}
                </span>
              )}
            </div>

            {display.title && (
              <h3 className="text-[14.5px] leading-5 font-medium break-words text-heading">
                <StyledContent text={display.title} />
              </h3>
            )}

            {display.body && (
              <p
                className={cn(
                  "text-[13.5px] leading-[20px] break-words whitespace-pre-wrap",
                  display.title ? "line-clamp-3 text-foreground/85" : "line-clamp-4 text-heading",
                )}
              >
                <StyledContent text={display.body} />
              </p>
            )}

            {links.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {links.map((link) => {
                  const href = link.url ?? undefined;
                  const label = link.title || link.domain || (href ? extractDomain(href) : "链接");
                  return href ? (
                    <a
                      key={link.id}
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => event.stopPropagation()}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-xl bg-muted px-2.5 py-1.5 text-xs transition-colors hover:bg-secondary"
                    >
                      <ExternalLink
                        size={12}
                        className="shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="truncate text-heading">{label}</span>
                    </a>
                  ) : (
                    <span
                      key={link.id}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-xl bg-muted px-2.5 py-1.5 text-xs"
                    >
                      <span className="truncate text-heading">{label}</span>
                    </span>
                  );
                })}
              </div>
            )}

            {audios.length > 0 && (
              <div className="space-y-1.5">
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

            {/* Extra file chips when a thumbnail/primary preview tile is already occupying column 2 */}
            {(thumbUrl ? files : files.slice(1)).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {(thumbUrl ? files : files.slice(1)).map((file) => {
                  const href = mediaUrl(file.url);
                  return href ? (
                    <a
                      key={file.id}
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => event.stopPropagation()}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-xl bg-muted px-2.5 py-1 text-xs transition-colors hover:bg-secondary"
                    >
                      <span className="shrink-0 text-[11px] font-medium text-brand">
                        {fileExtensionBadge(file.filename)}
                      </span>
                      <span className="truncate text-heading">{file.filename || "文件"}</span>
                    </a>
                  ) : null;
                })}
              </div>
            )}
          </div>

          {/* Bottom soft #tag pills + subtle thread chip */}
          {(entry.tags.length > 0 || (entry.thread_id && entry.thread_title)) && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {entry.tags.map((rawTag) => {
                const tag = normalizeTagName(rawTag);
                if (!tag) return null;
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      onTagClick(tag);
                    }}
                    className={cn(
                      "rounded-full px-2 py-0.5 text-[11px] leading-tight transition-opacity hover:opacity-85",
                      tagToneClass(tag),
                    )}
                  >
                    #{tag}
                  </button>
                );
              })}

              {entry.thread_id && entry.thread_title && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenThread(entry.thread_id!);
                  }}
                  className="inline-flex max-w-[168px] items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] leading-tight text-heading transition-colors hover:bg-secondary"
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-warm" aria-hidden="true" />
                  <span className="truncate">
                    {entry.thread_title}
                    {entry.thread_entry_count > 0 ? ` · ${entry.thread_entry_count}` : ""}
                  </span>
                </button>
              )}
            </div>
          )}

          {isOffline && (
            <div className="flex items-center gap-2 pt-0.5">
              {onRetryOffline && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-6 px-2 text-[11px]"
                  onClick={(event) => {
                    event.stopPropagation();
                    onRetryOffline();
                  }}
                >
                  <RotateCcw size={11} /> 重试
                </Button>
              )}
              {onDiscardOffline && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-6 px-2 text-[11px] text-destructive hover:text-destructive"
                  onClick={(event) => {
                    event.stopPropagation();
                    onDiscardOffline();
                  }}
                >
                  丢弃
                </Button>
              )}
            </div>
          )}
        </div>

        {/* Column 2: 76×76 Media Preview (photo OR mini-document paper tile) */}
        {thumbUrl ? (
          <div className="relative size-[76px] shrink-0 self-center overflow-hidden rounded-xl bg-muted">
            <img
              src={thumbUrl}
              alt="拾光缩略图"
              loading="lazy"
              className="size-full object-cover"
            />
            {extraImages > 0 && (
              <span className="absolute right-1 bottom-1 rounded-full bg-foreground/75 px-1.5 py-0.5 text-[11px] leading-none text-white tabular-nums">
                +{extraImages}
              </span>
            )}
          </div>
        ) : primaryFile ? (
          primaryFileHref ? (
            <a
              href={primaryFileHref}
              target="_blank"
              rel="noreferrer"
              title={primaryFile.filename || "文件"}
              aria-label={`打开文件 ${primaryFile.filename || "文件"}`}
              onClick={(event) => event.stopPropagation()}
              className="relative flex size-[76px] shrink-0 flex-col justify-between self-center overflow-hidden rounded-xl bg-white p-2 shadow-soft transition-transform hover:scale-[1.02]"
            >
              <div className="space-y-1.5 pt-0.5" aria-hidden="true">
                <span className="block h-1 w-full rounded-full bg-border-strong" />
                <span className="block h-1 w-4/5 rounded-full bg-border-strong/80" />
                <span className="block h-1 w-3/5 rounded-full bg-border-strong/60" />
              </div>
              <span className="line-clamp-1 pr-6 text-[11px] leading-tight text-muted-foreground">
                {primaryFile.filename || "文件"}
              </span>
              <span className="absolute right-1.5 bottom-1.5 rounded bg-foreground/85 px-1 py-0.5 text-[10px] leading-none font-medium text-white">
                {fileExtensionBadge(primaryFile.filename)}
              </span>
            </a>
          ) : (
            <div className="relative flex size-[76px] shrink-0 flex-col justify-between self-center overflow-hidden rounded-xl bg-white p-2 shadow-soft">
              <div className="space-y-1.5 pt-0.5" aria-hidden="true">
                <span className="block h-1 w-full rounded-full bg-border-strong" />
                <span className="block h-1 w-4/5 rounded-full bg-border-strong/80" />
              </div>
              <span className="line-clamp-1 pr-6 text-[11px] leading-tight text-muted-foreground">
                {primaryFile.filename || "文件"}
              </span>
              <span className="absolute right-1.5 bottom-1.5 rounded bg-foreground/85 px-1 py-0.5 text-[10px] leading-none font-medium text-white">
                {fileExtensionBadge(primaryFile.filename)}
              </span>
            </div>
          )
        ) : null}

        {/* Column 3: Far-right narrow action rail (⋮ top, Share bottom, hover ✦ / select) */}
        {!isOffline && (
          <div
            onClick={(event) => event.stopPropagation()}
            className="flex w-6 shrink-0 flex-col items-center justify-between self-stretch"
          >
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="更多操作"
                    className="size-6 rounded-full text-muted-foreground hover:text-heading"
                  >
                    <MoreVertical size={14} />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem value="pin" onSelect={() => onTogglePin(entry)}>
                  {entry.pinned ? <PinOff /> : <Pin />}
                  {entry.pinned ? "取消置顶" : "置顶"}
                </DropdownMenuItem>
                <DropdownMenuItem value="edit" onSelect={() => onOpenDetail(entry)}>
                  <Pencil /> 编辑 / 归入线索
                </DropdownMenuItem>
                <DropdownMenuItem value="handoff" onSelect={() => onHandoff(entry)}>
                  <Sparkles /> 和拾光聊聊
                </DropdownMenuItem>
                <DropdownMenuItem value="select" onSelect={() => onRequestSelect(entry.id)}>
                  <SquareCheck /> 多选
                </DropdownMenuItem>
                <DropdownMenuItem
                  value="delete"
                  variant="destructive"
                  onSelect={() => onDelete(entry)}
                >
                  <Trash2 /> 删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <div className="flex flex-col items-center gap-1">
              <StreamSelectionCheck
                value={entry.id}
                aria-label={isSelected ? "取消选择这条记录" : "选择这条记录"}
                className={cn(
                  "select-check relative flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-colors after:absolute after:-inset-2 after:content-['']",
                  isSelected
                    ? "border-brand bg-brand text-brand-foreground"
                    : "border-foreground/25 text-transparent hover:border-foreground/50",
                )}
              >
                <Check size={10} aria-hidden="true" />
              </StreamSelectionCheck>

              <Button
                variant="ghost"
                size="icon-xs"
                title="和拾光聊聊"
                aria-label="和拾光聊聊"
                className="reveal size-6 rounded-full text-muted-foreground hover:text-heading"
                onClick={() => onHandoff(entry)}
              >
                <Sparkles size={12} />
              </Button>
            </div>

            <Button
              variant="ghost"
              size="icon-xs"
              title="分享"
              aria-label="分享记录"
              className="size-6 rounded-full text-muted-foreground/80 hover:text-heading"
              onClick={() => onShare(entry)}
            >
              <Share2 size={14} />
            </Button>
          </div>
        )}
      </article>
    </div>
  );
}
