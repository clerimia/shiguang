import { artifactCategory, type ArtifactRevision } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  Copy,
  Download,
  ExternalLink,
  Link2,
  Maximize2,
  MoreHorizontal,
  Quote,
  Share2,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { ArtifactPreview } from "../components/ArtifactPreview";
import { ArtifactShareDialog } from "../components/ArtifactShareDialog";
import { useToast } from "../components/toast";
import { ConfirmDialog, Spinner } from "../components/ui";
import { api, ApiRequestError } from "../lib/api";
import { artifactPath, artifactVersionQuery, readArtifactVersion } from "../lib/artifact-api";
import { mergePendingHandoff, readPendingHandoff, writePendingHandoff } from "../lib/handoff";
import { queryKeys } from "../lib/query-keys";
import { DESKTOP_MEDIA_QUERY } from "../lib/shell-actions";
import { artifactTypeDotClass, artifactTypeLabel, cn, timeAgo } from "../lib/utils";

export const ArtifactDetailPage = () => {
  const { id = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [share, setShare] = useState<ArtifactRevision | null>(null);
  const [zoom, setZoom] = useState<ArtifactRevision | null>(null);
  const { version, error } = readArtifactVersion(location.search);
  const detail = useQuery({
    queryKey: queryKeys.artifact(id),
    queryFn: () => api.artifactDetail(id),
    enabled: Boolean(id) && !error,
    retry: false,
  });
  const pinned = useQuery(artifactVersionQuery(id, version));
  const revision = version === null ? detail.data?.current_revision : pinned.data;
  const latestPath = artifactPath(id);
  const back = () =>
    location.state?.fromArtifactSource ? navigate(-1) : navigate("/artifacts", { replace: true });
  const selectVersion = (next: number | null) => {
    navigate(next === null ? latestPath : artifactPath(id, next), {
      replace: true,
      state: location.state,
    });
  };
  const remove = useMutation({
    mutationFn: () => api.deleteArtifact(id),
    onSuccess: () => {
      setDeleteOpen(false);
      const taskId = detail.data?.artifact.task_id;
      queryClient.removeQueries({ queryKey: queryKeys.artifact(id) });
      queryClient.removeQueries({ queryKey: queryKeys.artifactShare(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.artifacts });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      if (taskId) void queryClient.invalidateQueries({ queryKey: queryKeys.task(taskId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      toast("交付已删除", "success");
      back();
    },
    onError: () => toast("删除失败", "error"),
  });

  if (!error && !detail.isError && (detail.isPending || (version !== null && pinned.isPending))) {
    return (
      <div className="flex h-full items-center justify-center py-20">
        <Spinner className="text-muted-foreground/50" />
      </div>
    );
  }
  const readError = detail.error ?? pinned.error;
  if (error || readError || !detail.data || !revision || revision.artifact_id !== id) {
    const missing = readError instanceof ApiRequestError && readError.status === 404;
    const message =
      error ?? (missing ? (detail.isError ? "交付不存在" : "交付版本不存在") : "无法读取交付");
    return (
      <div className="h-full overflow-y-auto px-3 py-20 text-center sm:px-4">
        <h1 className="text-lg font-medium text-heading">{message}</h1>
        <div className="mt-5 flex justify-center gap-2">
          <Button size="sm" variant="secondary" onClick={back}>
            返回
          </Button>
          {(error || (missing && !detail.isError)) && (
            <Button size="sm" variant="secondary" onClick={() => selectVersion(null)}>
              返回最新版本
            </Button>
          )}
          {!error && !missing && (
            <Button size="sm" onClick={() => void (detail.isError ? detail : pinned).refetch()}>
              重试
            </Button>
          )}
        </div>
      </div>
    );
  }

  const { artifact, revisions } = detail.data;
  const href = artifactPath(revision.artifact_id, revision.version);
  const category = artifactCategory(revision.type, revision.mime_type);
  const canPreview = revision.type !== "file" || category === "image";
  const copy = async (text: string, success: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(success, "success");
    } catch {
      toast("复制失败", "error");
    }
  };
  const quoteToChat = () => {
    const item = {
      id,
      kind: "artifact",
      preview: revision.title,
      version: revision.version,
    } as const;
    const merged = mergePendingHandoff(readPendingHandoff(), [item]);
    if (
      !merged.some(
        (entry) => entry.kind === "artifact" && entry.id === id && entry.version === item.version,
      )
    ) {
      toast("引用已满，请先移除部分引用", "error");
      return;
    }
    writePendingHandoff(merged);
    if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) navigate("/chat");
  };

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col space-y-4">
        <header className="flex flex-wrap items-center gap-1.5">
          <Button variant="secondary" size="icon" aria-label="返回" onClick={back}>
            <ChevronLeft />
          </Button>
          <Select
            value={version === null ? "latest" : String(version)}
            onValueChange={(next) => {
              if (typeof next === "string") selectVersion(next === "latest" ? null : Number(next));
            }}
          >
            <SelectTrigger aria-label="版本切换" className="max-w-32 tabular-nums">
              <span className="truncate">
                {version === null ? "最新 " : ""}v{revision.version}
              </span>
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value="latest">跟随最新</SelectItem>
              {revisions.map((item) => (
                <SelectItem key={item.id} value={String(item.version)}>
                  v{item.version} · {timeAgo(item.created_at)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              variant="secondary"
              size="icon"
              aria-label="公开分享"
              title="公开分享"
              onClick={() => setShare(revision)}
            >
              <Share2 />
            </Button>
            <Button variant="brand" size="sm" onClick={quoteToChat}>
              <Quote />
              引用进对话
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label="更多操作"
                className={buttonVariants({ variant: "secondary", size: "icon" })}
              >
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  value="private"
                  onSelect={() =>
                    void copy(new URL(href, window.location.origin).href, "已复制私人链接")
                  }
                >
                  <Link2 />
                  复制私人链接
                </DropdownMenuItem>
                {revision.type !== "file" && revision.content_text && (
                  <DropdownMenuItem
                    value="copy"
                    onSelect={() => void copy(revision.content_text!, "已复制内容")}
                  >
                    <Copy />
                    复制内容
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  value="delete"
                  variant="destructive"
                  onSelect={() => setDeleteOpen(true)}
                >
                  <Trash2 />
                  删除交付
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        {version !== null && version !== artifact.current_version && (
          <div
            className="flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground tabular-nums"
            aria-live="polite"
          >
            <span>正在查看 v{version}</span>
            <Button variant="ghost" size="xs" onClick={() => selectVersion(null)}>
              回到最新 v{artifact.current_version}
            </Button>
          </div>
        )}
        <article className="today-card min-w-0 rounded-[24px] p-4 wrap-anywhere sm:p-5">
          <h1 className="text-[18px] leading-7 font-medium text-heading">{revision.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn("size-1.5 rounded-full", artifactTypeDotClass(revision.type))}
              />
              {category === "image" ? "图片" : artifactTypeLabel(revision.type)}
            </span>
            {revision.language && <span>{revision.language}</span>}
            <span>v{revision.version}</span>
            <span>{timeAgo(revision.created_at)}</span>
            {revision.task_id && (
              <Link
                to={`/tasks/${encodeURIComponent(revision.task_id)}`}
                className="text-info hover:underline"
              >
                来源任务 →
              </Link>
            )}
            {revision.source_machine_path && (
              <span className="font-mono">{revision.source_machine_path}</span>
            )}
          </div>
          <div className="my-3 flex flex-wrap items-center justify-end gap-1">
            {canPreview && (
              <Button size="xs" variant="ghost" onClick={() => setZoom(revision)}>
                <Maximize2 />
                放大
              </Button>
            )}
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ variant: "ghost", size: "xs" })}
            >
              <ExternalLink />
              新页
            </a>
            <a
              href={api.artifactDownloadUrl(id, revision.version)}
              download
              aria-label="下载交付"
              className={buttonVariants({ variant: "ghost", size: "xs" })}
            >
              <Download />
              下载
            </a>
          </div>
          <ArtifactPreview key={revision.id} revision={revision} />
        </article>
      </div>
      {zoom?.artifact_id === id && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setZoom(null);
          }}
        >
          <DialogContent className="max-w-6xl grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
            <DialogTitle className="truncate pr-8">
              {zoom.title} v{zoom.version}
            </DialogTitle>
            <div className="min-h-0 overflow-auto">
              <ArtifactPreview revision={zoom} />
            </div>
          </DialogContent>
        </Dialog>
      )}
      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="删除这份交付的全部版本？"
        description="已有的公开链接也将失效。"
        confirmLabel="删除"
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
      {share?.artifact_id === id && (
        <ArtifactShareDialog revision={share} onClose={() => setShare(null)} />
      )}
    </div>
  );
};
