import type { MomentAttachment, Moment, Tag, ThreadSummary } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ExternalLink,
  FileText,
  GitBranch,
  ImagePlus,
  Link2,
  Mic,
  Paperclip,
  Pin,
  Plus,
  Share2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { HappenedAtPicker } from "@/components/stream/HappenedAtPicker";
import {
  MOMENT_FILE_ACCEPT,
  MOMENT_IMAGE_ACCEPT,
  useMomentDraft,
} from "@/components/stream/useMomentDraft";
import { VoicePlayer } from "@/components/stream/VoicePlayer";
import { VoiceRecorder } from "@/components/stream/VoiceRecorder";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { api, mediaUrl } from "@/lib/api";
import type { UploadedMomentAttachment } from "@/lib/moment-stream-store";
import { invalidateStreamQueries } from "@/lib/query-keys";
import {
  attachmentToInput,
  combineLocalDateTime,
  extractDomain,
  fileExtensionBadge,
  normalizeTagName,
  tagToneClass,
  toLocalDateInput,
  toLocalTimeInput,
} from "@/lib/stream-helpers";
import { cn, formatDateTime } from "@/lib/utils";

export function MomentDetailSheet({
  entry,
  availableTags,
  threads,
  onClose,
  onHandoff,
  onShare,
  onOpenThread,
  onDeleted,
}: {
  entry: Moment | null;
  availableTags: Tag[];
  threads: ThreadSummary[];
  onClose: () => void;
  onHandoff: (entry: Moment) => void;
  onShare: (entry: Moment) => void;
  onOpenThread: (threadId: string) => void;
  onDeleted?: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [content, setContent] = useState("");
  const [dateStr, setDateStr] = useState("");
  const [timeStr, setTimeStr] = useState("");
  const [pinned, setPinned] = useState(false);
  const [threadId, setThreadId] = useState<string>("");
  const [attachments, setAttachments] = useState<MomentAttachment[]>([]);
  const [attachmentsDirty, setAttachmentsDirty] = useState(false);
  const [zoomUrl, setZoomUrl] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleUploaded = useCallback((newAtt: UploadedMomentAttachment) => {
    setAttachments((current) => [...current, newAtt]);
    setAttachmentsDirty(true);
  }, []);
  const handleAddLink = useCallback((link: { url: string; title?: string }) => {
    const newAtt: MomentAttachment = {
      id: `new_${crypto.randomUUID()}`,
      kind: "link",
      r2_key: null,
      url: link.url,
      filename: null,
      mime_type: null,
      size_bytes: null,
      duration_ms: null,
      width: null,
      height: null,
      title: link.title || null,
      domain: extractDomain(link.url),
    };
    setAttachments((current) => [...current, newAtt]);
    setAttachmentsDirty(true);
  }, []);
  const handleDraftError = useCallback((message: string) => toast(message, "error"), [toast]);

  const draft = useMomentDraft({
    availableTags,
    onUploaded: handleUploaded,
    onAddLink: handleAddLink,
    onError: handleDraftError,
  });

  const {
    tags,
    chipTagNames: chipTags,
    tagInputOpen,
    setTagInputOpen,
    tagDraft,
    setTagDraft,
    toggleTag,
    commitTagDraft,
    cancelTagDraft,
    linkOpen,
    setLinkOpen,
    linkUrl,
    setLinkUrl,
    linkTitle,
    setLinkTitle,
    commitLink,
    toggleLinkPanel,
    voiceOpen,
    setVoiceOpen,
    toggleVoicePanel,
    uploading,
    uploadFile,
    uploadFiles,
    imageInputRef: imageRef,
    fileInputRef: fileRef,
    resetDraftControls,
  } = draft;

  useEffect(() => {
    if (!entry) return;
    setContent(entry.content);
    setDateStr(toLocalDateInput(entry.happened_at));
    setTimeStr(toLocalTimeInput(entry.happened_at));
    setPinned(entry.pinned);
    setThreadId(entry.thread_id ?? "");
    setAttachments(entry.attachments);
    setAttachmentsDirty(false);
    resetDraftControls(entry.tags.map(normalizeTagName).filter(Boolean));
    setZoomUrl(null);
  }, [entry, resetDraftControls]);

  const addLink = () => {
    commitLink();
  };

  const removeAttachment = (id: string) => {
    setAttachments((current) => current.filter((att) => att.id !== id));
    setAttachmentsDirty(true);
  };

  const save = useMutation({
    mutationFn: async () => {
      if (!entry) return;
      const happenedAt = combineLocalDateTime(dateStr, timeStr);
      const nextAttachments = attachmentsDirty ? attachments.map(attachmentToInput) : undefined;

      return api.updateMoment(entry.id, {
        content,
        happened_at: happenedAt,
        pinned,
        tags,
        thread_id: threadId || null,
        ...(nextAttachments !== undefined ? { attachments: nextAttachments } : {}),
      });
    },
    onSuccess: async () => {
      await invalidateStreamQueries(queryClient);
      toast("已保存", "success");
      onClose();
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteMoment(id),
    onSuccess: async (_data, id) => {
      setConfirmDelete(false);
      await invalidateStreamQueries(queryClient);
      toast("已删除", "success");
      onDeleted?.(id);
      onClose();
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  const images = attachments.filter((att) => att.kind === "image" && Boolean(att.url));
  const files = attachments.filter((att) => att.kind === "file");
  const links = attachments.filter((att) => att.kind === "link");
  const audios = attachments.filter((att) => att.kind === "audio" && Boolean(att.url));

  const hasContent = Boolean(content.trim() || attachments.length > 0);

  return (
    <>
      <Sheet open={entry !== null} side="bottom" onOpenChange={(next) => !next && onClose()}>
        <SheetContent
          showCloseButton={false}
          className="max-h-[92dvh] w-full max-w-[560px] gap-0 overflow-hidden bg-modal-surface p-0"
        >
          <SheetHeader className="flex-row items-center justify-between border-b border-border px-4 py-3">
            <Button variant="ghost" size="icon-sm" aria-label="关闭" onClick={onClose}>
              <X size={16} />
            </Button>
            <SheetTitle className="text-[15px]">记录详情</SheetTitle>
            <Button
              variant="default"
              size="sm"
              disabled={!hasContent || uploading || save.isPending}
              onClick={() => save.mutate()}
              className="min-w-14"
            >
              {save.isPending ? <Spinner className="size-3.5" /> : "保存"}
            </Button>
          </SheetHeader>

          {entry && (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
              {/* Timestamp + Pin */}
              <div className="flex flex-wrap items-center gap-2">
                <HappenedAtPicker
                  dateStr={dateStr}
                  timeStr={timeStr}
                  onDateChange={setDateStr}
                  onTimeChange={setTimeStr}
                  dateAriaLabel="修改日期"
                  timeAriaLabel="修改时间"
                />
                <button
                  type="button"
                  aria-pressed={pinned}
                  onClick={() => setPinned((prev) => !prev)}
                  className={cn(
                    "ml-auto inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs transition-colors",
                    pinned
                      ? "bg-warm-soft font-medium text-warm-ink"
                      : "bg-white text-muted-foreground hover:text-heading",
                  )}
                >
                  <Pin size={12} />
                  {pinned ? "已置顶" : "置顶"}
                </button>
              </div>

              {/* Editable content */}
              <Textarea
                value={content}
                rows={4}
                autoResize
                submitShortcut="mod+enter"
                onSubmit={() => {
                  if (hasContent && !uploading && !save.isPending) save.mutate();
                }}
                placeholder="记录内容"
                className="min-h-24 bg-white text-[14px] leading-6"
                onChange={(event) => setContent(event.target.value)}
              />

              {/* Multi-image gallery */}
              {images.length > 0 && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {images.map((img) => {
                    const src = mediaUrl(img.url);
                    if (!src) return null;
                    return (
                      <div
                        key={img.id}
                        className="group relative aspect-square overflow-hidden rounded-xl bg-muted"
                      >
                        <button
                          type="button"
                          onClick={() => setZoomUrl(src)}
                          className="size-full overflow-hidden"
                        >
                          <img
                            src={src}
                            alt={img.filename || "拾光图片"}
                            className="size-full object-cover transition-transform hover:scale-[1.03]"
                          />
                        </button>
                        <button
                          type="button"
                          aria-label="移除图片"
                          onClick={() => removeAttachment(img.id)}
                          className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-foreground/75 text-white"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Audio playback */}
              {audios.map((audio) => {
                const src = mediaUrl(audio.url);
                if (!src) return null;
                return (
                  <div key={audio.id} className="flex items-center gap-2">
                    <VoicePlayer
                      src={src}
                      durationMs={audio.duration_ms}
                      seed={audio.id}
                      className="bg-white"
                    />
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="移除语音"
                      onClick={() => removeAttachment(audio.id)}
                    >
                      <X size={13} />
                    </Button>
                  </div>
                );
              })}

              {/* Files */}
              {files.map((file) => {
                const href = mediaUrl(file.url);
                return (
                  <div
                    key={file.id}
                    className="flex items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 text-xs"
                  >
                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        className="flex min-w-0 flex-1 items-center gap-2 hover:underline"
                      >
                        <FileText size={13} className="shrink-0 text-brand" />
                        <span className="shrink-0 font-medium text-brand">
                          {fileExtensionBadge(file.filename)}
                        </span>
                        <span className="truncate text-heading">{file.filename || "下载文件"}</span>
                      </a>
                    ) : (
                      <span className="truncate text-heading">{file.filename || "文件"}</span>
                    )}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="移除文件"
                      onClick={() => removeAttachment(file.id)}
                    >
                      <X size={13} />
                    </Button>
                  </div>
                );
              })}

              {/* Links */}
              {links.map((link) => {
                const href = link.url ?? undefined;
                const label = link.title || link.domain || (href ? extractDomain(href) : "链接");
                return (
                  <div
                    key={link.id}
                    className="flex items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 text-xs"
                  >
                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        className="flex min-w-0 flex-1 items-center gap-2 hover:underline"
                      >
                        <ExternalLink size={13} className="shrink-0 text-muted-foreground" />
                        <span className="truncate text-heading">{label}</span>
                      </a>
                    ) : (
                      <span className="truncate text-heading">{label}</span>
                    )}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="移除链接"
                      onClick={() => removeAttachment(link.id)}
                    >
                      <X size={13} />
                    </Button>
                  </div>
                );
              })}

              {/* Add more attachments */}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={imageRef}
                  type="file"
                  accept={MOMENT_IMAGE_ACCEPT}
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    void uploadFiles(Array.from(event.target.files ?? []));
                  }}
                />
                <input
                  ref={fileRef}
                  type="file"
                  accept={MOMENT_FILE_ACCEPT}
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    void uploadFiles(Array.from(event.target.files ?? []));
                  }}
                />
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={uploading}
                  onClick={() => imageRef.current?.click()}
                >
                  <ImagePlus size={12} /> 照片
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={uploading}
                  onClick={() => fileRef.current?.click()}
                >
                  <Paperclip size={12} /> 文件
                </Button>
                <Button variant="secondary" size="xs" onClick={toggleLinkPanel}>
                  <Link2 size={12} /> 链接
                </Button>
                <Button variant="secondary" size="xs" onClick={toggleVoicePanel}>
                  <Mic size={12} /> 语音
                </Button>
                {uploading && <Spinner className="size-3.5 text-muted-foreground" />}
              </div>

              {linkOpen && (
                <div className="space-y-2 rounded-2xl bg-white p-3">
                  <Input
                    value={linkUrl}
                    placeholder="https://example.com"
                    aria-label="新增链接地址"
                    onChange={(event) => setLinkUrl(event.target.value)}
                  />
                  <Input
                    value={linkTitle}
                    placeholder="标题（可选）"
                    aria-label="新增链接标题"
                    onChange={(event) => setLinkTitle(event.target.value)}
                  />
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" size="xs" onClick={() => setLinkOpen(false)}>
                      取消
                    </Button>
                    <Button variant="brand" size="xs" onClick={addLink}>
                      添加
                    </Button>
                  </div>
                </div>
              )}

              {voiceOpen && (
                <VoiceRecorder
                  uploading={uploading}
                  onUpload={uploadFile}
                  onCancel={() => setVoiceOpen(false)}
                />
              )}

              {/* Tags */}
              <div className="flex flex-wrap items-center gap-1.5">
                {chipTags.map((tag) => {
                  const active = tags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleTag(tag)}
                      className={cn(
                        "rounded-full px-2.5 py-1 text-xs transition-colors",
                        active
                          ? "bg-primary font-medium text-primary-foreground"
                          : tagToneClass(tag),
                      )}
                    >
                      #{tag}
                    </button>
                  );
                })}
                {tagInputOpen ? (
                  <Input
                    value={tagDraft}
                    autoFocus
                    maxLength={40}
                    placeholder="标签名"
                    aria-label="新增标签"
                    className="h-7 w-24 rounded-full bg-white px-2.5 text-xs"
                    onChange={(event) => setTagDraft(event.target.value)}
                    onBlur={commitTagDraft}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitTagDraft();
                      }
                      if (event.key === "Escape") {
                        cancelTagDraft();
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => setTagInputOpen(true)}
                    className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-2.5 text-xs text-muted-foreground hover:text-heading"
                  >
                    <Plus size={12} /> 添加标签
                  </button>
                )}
              </div>

              {/* Thread assignment */}
              <div className="flex items-center gap-2">
                <GitBranch size={13} className="shrink-0 text-warm" />
                <Select
                  value={threadId || "__none__"}
                  onValueChange={(next) => {
                    setThreadId(!next || next === "__none__" ? "" : next);
                  }}
                >
                  <SelectTrigger
                    aria-label="归属线索"
                    className="h-9 flex-1 rounded-xl border border-input bg-white px-3 text-xs font-normal text-heading shadow-none backdrop-blur-none"
                  >
                    <SelectValue>
                      {threads.find((item) => item.id === threadId)?.title ?? "不归入线索"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent className="z-50">
                    <SelectItem value="__none__">不归入线索</SelectItem>
                    {threads.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {threadId && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      onClose();
                      onOpenThread(threadId);
                    }}
                  >
                    展开线索
                  </Button>
                )}
              </div>

              {/* Meta & actions footer */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  创建于 {formatDateTime(entry.created_at)}
                </span>
                <div className="flex items-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => onShare(entry)}>
                    <Share2 size={13} /> 分享
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      onHandoff(entry);
                      onClose();
                    }}
                  >
                    <Sparkles size={13} /> 和拾光聊聊
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:bg-danger-soft hover:text-destructive"
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 size={13} /> 删除
                  </Button>
                </div>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={zoomUrl !== null} onOpenChange={(next) => !next && setZoomUrl(null)}>
        <DialogContent className="max-w-3xl bg-modal-surface p-2">
          <DialogTitle className="sr-only">图片预览</DialogTitle>
          {zoomUrl && (
            <img
              src={zoomUrl}
              alt="拾光大图预览"
              className="max-h-[80dvh] w-full rounded-xl object-contain"
            />
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="删除这条记录？"
        description="已带入对话的内容不受影响。"
        confirmLabel="确认删除"
        pending={remove.isPending}
        onConfirm={() => {
          if (entry) remove.mutate(entry.id);
        }}
      />
    </>
  );
}
