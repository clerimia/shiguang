import type { Tag } from "@shiguang/shared";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  uploadMomentAttachment,
  type UploadedMomentAttachment,
} from "@/lib/moment-stream-store";
import { extractHashtags, isSafeHttpUrl, normalizeTagName } from "@/lib/stream-helpers";

export const MOMENT_IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export const MOMENT_FILE_ACCEPT =
  "application/pdf,text/plain,text/markdown,text/csv,application/json,application/zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx";

export interface UseMomentDraftOptions {
  availableTags: Tag[];
  content?: string;
  autoDetectHashtags?: boolean;
  onUploaded: (attachment: UploadedMomentAttachment) => void;
  onAddLink: (link: { url: string; title?: string }) => void;
  onError: (message: string) => void;
}

export function useMomentDraft({
  availableTags,
  content = "",
  autoDetectHashtags = false,
  onUploaded,
  onAddLink,
  onError,
}: UseMomentDraftOptions) {
  const [tags, setTags] = useState<string[]>([]);
  const [tagInputOpen, setTagInputOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkTitle, setLinkTitle] = useState("");
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [uploading, setUploading] = useState(false);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const detectedTags = useMemo(
    () => (autoDetectHashtags ? extractHashtags(content) : []),
    [autoDetectHashtags, content],
  );

  const mergedTags = useMemo(() => {
    if (!autoDetectHashtags) return tags;
    return [...new Set<string>([...tags, ...detectedTags])];
  }, [autoDetectHashtags, tags, detectedTags]);

  const chipTagNames = useMemo(() => {
    const set = new Set<string>(availableTags.map((item) => item.name));
    for (const tag of mergedTags) set.add(tag);
    return [...set];
  }, [availableTags, mergedTags]);

  const resetDraftControls = useCallback((nextTags: string[] = []) => {
    setTags(nextTags);
    setTagInputOpen(false);
    setTagDraft("");
    setLinkOpen(false);
    setLinkUrl("");
    setLinkTitle("");
    setVoiceOpen(false);
  }, []);

  const uploadFile = useCallback(
    async (rawFile: File, durationMs?: number) => {
      setUploading(true);
      try {
        const result = await uploadMomentAttachment(rawFile, durationMs);
        onUploaded(result);
        if (result.kind === "audio") setVoiceOpen(false);
      } catch (error) {
        onError(error instanceof Error ? error.message : "上传失败");
      } finally {
        setUploading(false);
        if (imageInputRef.current) imageInputRef.current.value = "";
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [onUploaded, onError],
  );

  const uploadFiles = useCallback(
    async (files: File[]) => {
      for (const file of files) {
        await uploadFile(file);
      }
    },
    [uploadFile],
  );

  const toggleTag = useCallback((raw: string) => {
    const clean = normalizeTagName(raw);
    if (!clean) return;
    setTags((current) =>
      current.includes(clean) ? current.filter((item) => item !== clean) : [...current, clean],
    );
  }, []);

  const commitTagDraft = useCallback(() => {
    const clean = normalizeTagName(tagDraft);
    if (clean) {
      setTags((current) => (current.includes(clean) ? current : [...current, clean]));
    }
    setTagDraft("");
    setTagInputOpen(false);
  }, [tagDraft]);

  const cancelTagDraft = useCallback(() => {
    setTagDraft("");
    setTagInputOpen(false);
  }, []);

  const commitLink = useCallback(() => {
    const trimmed = linkUrl.trim();
    if (!isSafeHttpUrl(trimmed)) {
      onError("请输入有效的 http/https 链接");
      return false;
    }
    const title = linkTitle.trim();
    onAddLink({ url: trimmed, ...(title ? { title } : {}) });
    setLinkUrl("");
    setLinkTitle("");
    setLinkOpen(false);
    return true;
  }, [linkUrl, linkTitle, onAddLink, onError]);

  const toggleLinkPanel = useCallback(() => {
    setLinkOpen((prev) => !prev);
    setVoiceOpen(false);
  }, []);

  const toggleVoicePanel = useCallback(() => {
    setVoiceOpen((prev) => !prev);
    setLinkOpen(false);
  }, []);

  return {
    tags,
    setTags,
    detectedTags,
    mergedTags,
    chipTagNames,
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
    imageInputRef,
    fileInputRef,
    resetDraftControls,
  };
}
