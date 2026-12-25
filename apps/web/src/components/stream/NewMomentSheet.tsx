import type {
  StreamAttachmentInput,
  StreamTag,
  StreamThreadSummary,
} from "@shiguang/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ExternalLink,
  FileText,
  GitBranch,
  Link2,
  Mic,
  Pin,
  Plus,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { HappenedAtPicker } from "@/components/stream/HappenedAtPicker";
import { VoiceRecorder } from "@/components/stream/VoiceRecorder";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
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
import { api } from "@/lib/api";
import {
  combineLocalDateTime,
  compressImageIfNeeded,
  extractDomain,
  extractHashtags,
  fileExtensionBadge,
  formatDurationMs,
  isImageFile,
  isSafeHttpUrl,
  normalizeTagName,
  tagToneClass,
  toLocalDateInput,
  toLocalTimeInput,
} from "@/lib/stream-helpers";
import { enqueueOfflineCapture, isLikelyNetworkError } from "@/lib/stream-offline";
import { cn } from "@/lib/utils";

interface UploadedDraftItem {
  id: string;
  kind: "image" | "audio" | "file";
  r2_key: string;
  url: string;
  filename: string | null;
  mime_type: string;
  size_bytes: number;
  duration_ms: number | null;
}

interface LinkDraftItem {
  id: string;
  url: string;
  title?: string;
}

const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const FILE_ACCEPT =
  "application/pdf,text/plain,text/markdown,text/csv,application/json,application/zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx";
const MAX_CONTENT_LENGTH = 20_000;

export function NewMomentSheet({
  open,
  onClose,
  availableTags,
  threads,
  defaultThreadId,
  initialFiles,
  initialContent,
  initialLinks,
  onSaved,
  onQueuedOffline,
}: {
  open: boolean;
  onClose: () => void;
  availableTags: StreamTag[];
  threads: StreamThreadSummary[];
  defaultThreadId?: string;
  initialFiles?: File[];
  initialContent?: string;
  initialLinks?: Array<{ url: string; title?: string }>;
  onSaved?: () => void;
  onQueuedOffline?: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [content, setContent] = useState("");
  const [dateStr, setDateStr] = useState(() => toLocalDateInput(new Date().toISOString()));
  const [timeStr, setTimeStr] = useState(() => toLocalTimeInput(new Date().toISOString()));
  const [pinned, setPinned] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagInputOpen, setTagInputOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [threadId, setThreadId] = useState<string>(defaultThreadId ?? "");
  const [newThreadTitle, setNewThreadTitle] = useState("");
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [uploads, setUploads] = useState<UploadedDraftItem[]>([]);
  const [links, setLinks] = useState<LinkDraftItem[]>([]);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkTitle, setLinkTitle] = useState("");
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const consumedFilesRef = useRef<File[] | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const nowIso = new Date().toISOString();
    setContent(initialContent ?? "");
    setDateStr(toLocalDateInput(nowIso));
    setTimeStr(toLocalTimeInput(nowIso));
    setPinned(false);
    setSelectedTags([]);
    setTagInputOpen(false);
    setTagDraft("");
    setThreadId(defaultThreadId ?? "");
    setNewThreadTitle("");
    setNewThreadOpen(false);
    setUploads([]);
    setLinks(
      (initialLinks ?? []).map((item) => ({
        id: crypto.randomUUID(),
        url: item.url,
        ...(item.title ? { title: item.title } : {}),
      })),
    );
    setLinkOpen(false);
    setLinkUrl("");
    setLinkTitle("");
    setVoiceOpen(false);
    consumedFilesRef.current = undefined;
  }, [open, defaultThreadId, initialContent, initialLinks]);

  const uploadFile = async (rawFile: File, durationMs?: number) => {
    setUploading(true);
    try {
      const file = isImageFile(rawFile) ? await compressImageIfNeeded(rawFile) : rawFile;
      const result = await api.uploadStreamMedia(
        file,
        durationMs !== undefined ? { duration_ms: durationMs } : undefined,
      );
      setUploads((current) => [
        ...current,
        {
          id: crypto.randomUUID(),
          kind: result.kind,
          r2_key: result.r2_key,
          url: result.url,
          filename: result.filename ?? file.name,
          mime_type: result.mime_type,
          size_bytes: result.size_bytes,
          duration_ms: result.duration_ms,
        },
      ]);
      if (result.kind === "audio") setVoiceOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : "上传失败", "error");
    } finally {
      setUploading(false);
      if (imageInputRef.current) imageInputRef.current.value = "";
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  useEffect(() => {
    if (!open || !initialFiles || initialFiles.length === 0) return;
    if (consumedFilesRef.current === initialFiles) return;
    consumedFilesRef.current = initialFiles;
    void (async () => {
      for (const file of initialFiles) {
        await uploadFile(file);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFiles]);

  const detectedTags = useMemo(() => extractHashtags(content), [content]);
  const allMergedTags = useMemo(() => {
    const set = new Set<string>([...selectedTags, ...detectedTags]);
    return [...set];
  }, [selectedTags, detectedTags]);

  const chipTagNames = useMemo(() => {
    const set = new Set<string>(availableTags.map((item) => item.name));
    for (const tag of allMergedTags) set.add(tag);
    return [...set];
  }, [availableTags, allMergedTags]);

  const toggleTag = (raw: string) => {
    const tag = normalizeTagName(raw);
    if (!tag) return;
    setSelectedTags((current) =>
      current.includes(tag) ? current.filter((item) => item !== tag) : [...current, tag],
    );
  };

  const commitTagDraft = () => {
    const clean = normalizeTagName(tagDraft);
    if (!clean) {
      setTagInputOpen(false);
      return;
    }
    setSelectedTags((current) => (current.includes(clean) ? current : [...current, clean]));
    setTagDraft("");
    setTagInputOpen(false);
  };

  const addLink = () => {
    const trimmed = linkUrl.trim();
    if (!isSafeHttpUrl(trimmed)) {
      toast("请输入有效的 http/https 链接", "error");
      return;
    }
    setLinks((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        url: trimmed,
        ...(linkTitle.trim() ? { title: linkTitle.trim() } : {}),
      },
    ]);
    setLinkUrl("");
    setLinkTitle("");
    setLinkOpen(false);
  };

  const imageUploads = uploads.filter((item) => item.kind === "image");
  const otherUploads = uploads.filter((item) => item.kind !== "image");
  const hasPayload = Boolean(content.trim() || uploads.length > 0 || links.length > 0);
  const canSave = hasPayload && !uploading && !saving;

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    const happenedAt = combineLocalDateTime(dateStr, timeStr);
    const clientEventId = crypto.randomUUID();
    const trimmedContent = content.trim();
    const trimmedNewThread = newThreadTitle.trim();

    const attachments: StreamAttachmentInput[] = [
      ...uploads.map((item) => ({
        kind: item.kind,
        r2_key: item.r2_key,
        ...(item.filename ? { filename: item.filename } : {}),
        mime_type: item.mime_type,
        size_bytes: item.size_bytes,
        ...(item.duration_ms !== null ? { duration_ms: item.duration_ms } : {}),
      })),
      ...links.map((item) => ({
        kind: "link" as const,
        url: item.url,
        ...(item.title ? { title: item.title } : {}),
      })),
    ];

    const offlineEligible = uploads.length === 0;
    const queueOffline = async () => {
      await enqueueOfflineCapture({
        client_event_id: clientEventId,
        happened_at: happenedAt,
        created_at: new Date().toISOString(),
        content: trimmedContent,
        tags: allMergedTags,
        pinned,
        ...(threadId ? { thread_id: threadId } : {}),
        ...(!threadId && trimmedNewThread ? { thread_title: trimmedNewThread } : {}),
        links: links.map((item) => ({
          url: item.url,
          ...(item.title ? { title: item.title } : {}),
        })),
      });
      toast("已暂存，联网后自动同步");
      onQueuedOffline?.();
      onClose();
    };

    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false && offlineEligible) {
        await queueOffline();
        return;
      }

      await api.createStreamEntry({
        ...(trimmedContent ? { content: trimmedContent } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(allMergedTags.length > 0 ? { tags: allMergedTags } : {}),
        happened_at: happenedAt,
        pinned,
        ...(threadId ? { thread_id: threadId } : {}),
        ...(!threadId && trimmedNewThread ? { thread_title: trimmedNewThread } : {}),
        client_event_id: clientEventId,
      });

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-threads"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-tags"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      onSaved?.();
      onClose();
    } catch (error) {
      if (offlineEligible && isLikelyNetworkError(error)) {
        await queueOffline();
        return;
      }
      toast(error instanceof Error ? error.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet open={open} side="bottom" onOpenChange={(next) => !next && !saving && onClose()}>
      <SheetContent
        showCloseButton={false}
        className="max-h-[90dvh] w-full max-w-[540px] gap-0 overflow-hidden bg-modal-surface p-0"
      >
        <SheetHeader className="flex-row items-center justify-between border-b border-border px-4 py-3">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="取消"
            disabled={saving}
            onClick={onClose}
          >
            <X size={16} />
          </Button>
          <SheetTitle className="text-[15px]">记下一刻</SheetTitle>
          <Button
            variant="default"
            size="sm"
            disabled={!canSave}
            onClick={() => void submit()}
            className="min-w-16 gap-1"
          >
            {saving ? <Spinner className="size-3.5" /> : <Check size={14} />}
            保存
          </Button>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
          {/* Section 1: 50/50 Date & Time white rounded cards */}
          <div className="grid grid-cols-2 gap-2.5">
            <HappenedAtPicker
              variant="card"
              dateStr={dateStr}
              timeStr={timeStr}
              onDateChange={setDateStr}
              onTimeChange={setTimeStr}
              dateAriaLabel="记录日期"
              timeAriaLabel="记录时间"
            />
          </div>

          {/* Section 2: Full-width white rounded textarea card with subtle character counter */}
          <div className="rounded-2xl bg-white p-1 shadow-soft">
            <Textarea
              value={content}
              rows={4}
              maxLength={MAX_CONTENT_LENGTH}
              autoResize
              autoFocus
              submitShortcut="mod+enter"
              onSubmit={() => void submit()}
              placeholder="记下此刻的想法，支持 #标签…"
              className="min-h-24 border-0 bg-transparent px-3 py-2 text-[14px] leading-6 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
              onChange={(event) => setContent(event.target.value)}
            />
            <div className="flex justify-end px-3 pb-1.5">
              <span className="text-[11px] text-muted-foreground/70 tabular-nums">
                {content.length}/{MAX_CONTENT_LENGTH}
              </span>
            </div>
          </div>

          {/* Section 3: 照片 — horizontal thumbnails + dashed square icon-only + tile */}
          <div className="space-y-2">
            <div className="px-0.5 text-xs font-medium text-muted-foreground">照片</div>
            <div className="no-scrollbar flex items-center gap-2.5 overflow-x-auto pb-0.5">
              <input
                ref={imageInputRef}
                type="file"
                accept={IMAGE_ACCEPT}
                multiple
                className="hidden"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  void (async () => {
                    for (const file of files) await uploadFile(file);
                  })();
                }}
              />
              {imageUploads.map((img) => (
                <div
                  key={img.id}
                  className="relative size-18 shrink-0 overflow-hidden rounded-xl bg-muted"
                >
                  <img
                    src={img.url}
                    alt={img.filename || "图片"}
                    className="size-full object-cover"
                  />
                  <button
                    type="button"
                    aria-label="移除图片"
                    onClick={() =>
                      setUploads((current) => current.filter((item) => item.id !== img.id))
                    }
                    className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-foreground/75 text-white"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                aria-label="添加照片"
                disabled={uploading}
                onClick={() => imageInputRef.current?.click()}
                className="flex size-18 shrink-0 items-center justify-center rounded-xl border border-dashed border-border-strong bg-white/70 text-muted-foreground transition-colors hover:bg-white hover:text-heading disabled:opacity-50"
              >
                {uploading ? <Spinner className="size-4" /> : <Plus size={18} />}
              </button>
            </div>
          </div>

          {/* Section 4: 附件 — 3 tall vertical soft-tinted semantic tiles */}
          <div className="space-y-2">
            <div className="px-0.5 text-xs font-medium text-muted-foreground">附件</div>
            <div className="grid grid-cols-3 gap-2.5">
              <input
                ref={fileInputRef}
                type="file"
                accept={FILE_ACCEPT}
                multiple
                className="hidden"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  void (async () => {
                    for (const file of files) await uploadFile(file);
                  })();
                }}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="flex flex-col items-center justify-center gap-1.5 rounded-2xl bg-info-soft py-4 text-xs font-medium text-info transition-opacity hover:opacity-85 disabled:opacity-50"
              >
                <FileText size={18} aria-hidden="true" />
                <span>选择文件</span>
              </button>
              <button
                type="button"
                aria-pressed={linkOpen}
                onClick={() => {
                  setLinkOpen((prev) => !prev);
                  setVoiceOpen(false);
                }}
                className={cn(
                  "flex flex-col items-center justify-center gap-1.5 rounded-2xl bg-success-soft py-4 text-xs font-medium text-success transition-opacity hover:opacity-85",
                  linkOpen && "ring-2 ring-success/40",
                )}
              >
                <Link2 size={18} aria-hidden="true" />
                <span>添加链接</span>
              </button>
              <button
                type="button"
                aria-pressed={voiceOpen}
                onClick={() => {
                  setVoiceOpen((prev) => !prev);
                  setLinkOpen(false);
                }}
                className={cn(
                  "flex flex-col items-center justify-center gap-1.5 rounded-2xl bg-warm-soft py-4 text-xs font-medium text-warm-ink transition-opacity hover:opacity-85",
                  voiceOpen && "ring-2 ring-warm/40",
                )}
              >
                <Mic size={18} aria-hidden="true" />
                <span>录制语音</span>
              </button>
            </div>
          </div>

          {linkOpen && (
            <div className="space-y-2 rounded-2xl bg-white p-3">
              <Input
                value={linkUrl}
                autoFocus
                placeholder="https://example.com"
                aria-label="链接地址"
                onChange={(event) => setLinkUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addLink();
                }}
              />
              <Input
                value={linkTitle}
                placeholder="标题（可选）"
                aria-label="链接标题"
                onChange={(event) => setLinkTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addLink();
                }}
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

          {/* Attached files / audios / links list */}
          {(otherUploads.length > 0 || links.length > 0) && (
            <div className="space-y-1.5">
              {otherUploads.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {item.kind === "audio" ? (
                      <Mic size={13} className="shrink-0 text-warm" />
                    ) : (
                      <FileText size={13} className="shrink-0 text-brand" />
                    )}
                    {item.kind === "file" && (
                      <span className="shrink-0 text-[11px] font-medium text-brand">
                        {fileExtensionBadge(item.filename)}
                      </span>
                    )}
                    <span className="truncate text-heading">
                      {item.kind === "audio"
                        ? `语音 ${formatDurationMs(item.duration_ms)}`
                        : item.filename || "文件"}
                    </span>
                  </div>
                  <button
                    type="button"
                    aria-label="移除附件"
                    onClick={() =>
                      setUploads((current) => current.filter((att) => att.id !== item.id))
                    }
                    className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-heading"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
              {links.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ExternalLink size={13} className="shrink-0 text-muted-foreground" />
                    <span className="truncate text-heading">
                      {item.title || extractDomain(item.url)}
                    </span>
                  </div>
                  <button
                    type="button"
                    aria-label="移除链接"
                    onClick={() =>
                      setLinks((current) => current.filter((att) => att.id !== item.id))
                    }
                    className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-heading"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Section 5: 标签 — soft pills + dashed rounded-full + 添加标签 */}
          <div className="space-y-2">
            <div className="px-0.5 text-xs font-medium text-muted-foreground">标签</div>
            <div className="flex flex-wrap items-center gap-1.5">
              {chipTagNames.map((tag) => {
                const active = allMergedTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleTag(tag)}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-xs transition-all",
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
                  aria-label="添加标签"
                  className="h-7 w-24 rounded-full bg-white px-2.5 text-xs"
                  onChange={(event) => setTagDraft(event.target.value)}
                  onBlur={commitTagDraft}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitTagDraft();
                    }
                    if (event.key === "Escape") {
                      setTagDraft("");
                      setTagInputOpen(false);
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setTagInputOpen(true)}
                  className="inline-flex h-7 items-center gap-1 rounded-full border border-dashed border-warm/45 bg-white/70 px-3 text-xs text-warm-ink transition-colors hover:bg-white"
                >
                  <Plus size={12} /> 添加标签
                </button>
              )}
            </div>
          </div>

          {/* Section 6: Bottom quiet row — Thread Select + compact Pin toggle */}
          <div className="space-y-2 pt-1">
            <div className="flex items-center gap-2">
              <GitBranch size={13} className="shrink-0 text-warm" aria-hidden="true" />
              <Select
                value={newThreadOpen ? "__new__" : threadId || "__none__"}
                onValueChange={(next) => {
                  const val = next ?? "__none__";
                  if (val === "__new__") {
                    setNewThreadOpen(true);
                    setThreadId("");
                  } else if (val === "__none__") {
                    setNewThreadOpen(false);
                    setNewThreadTitle("");
                    setThreadId("");
                  } else {
                    setNewThreadOpen(false);
                    setNewThreadTitle("");
                    setThreadId(val);
                  }
                }}
              >
                <SelectTrigger
                  aria-label="归入线索"
                  className="h-9 flex-1 rounded-xl border border-input bg-white px-3 text-xs font-normal text-heading shadow-none backdrop-blur-none"
                >
                  <SelectValue>
                    {newThreadOpen
                      ? "＋ 新建线索…"
                      : (threads.find((item) => item.id === threadId)?.title ?? "不归入线索")}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="z-50">
                  <SelectItem value="__none__">不归入线索</SelectItem>
                  {threads.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.title}
                    </SelectItem>
                  ))}
                  <SelectItem value="__new__">＋ 新建线索…</SelectItem>
                </SelectContent>
              </Select>

              <button
                type="button"
                aria-pressed={pinned}
                onClick={() => setPinned((prev) => !prev)}
                className={cn(
                  "inline-flex h-9 shrink-0 items-center gap-1 rounded-xl px-3 text-xs transition-colors",
                  pinned
                    ? "bg-warm-soft font-medium text-warm-ink"
                    : "bg-white text-muted-foreground hover:text-heading",
                )}
              >
                <Pin size={12} aria-hidden="true" />
                {pinned ? "已置顶" : "置顶"}
              </button>
            </div>

            {newThreadOpen && (
              <Input
                value={newThreadTitle}
                maxLength={80}
                placeholder="新线索名称"
                aria-label="新线索名称"
                className="bg-white text-xs"
                onChange={(event) => setNewThreadTitle(event.target.value)}
              />
            )}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
