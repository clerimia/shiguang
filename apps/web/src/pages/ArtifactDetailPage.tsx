import type { ArtifactRevision } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Link2,
  Maximize2,
  MoreHorizontal,
  Quote,
  Share2,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ArtifactShareDialog } from "../components/ArtifactShareDialog";
import { ArtifactWebPreview } from "../components/ArtifactWebPreview";
import { Markdown } from "../components/Markdown";
import { useToast } from "../components/toast";
import { ConfirmDialog, Modal, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { mergePendingHandoff, readPendingHandoff, writePendingHandoff } from "../lib/handoff";
import { DESKTOP_MEDIA_QUERY } from "../lib/shell-actions";
import { artifactTypeDotClass, artifactTypeLabel, cn, formatBytes, timeAgo } from "../lib/utils";

const SAFE_BITMAP_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const normalizeMime = (mime: string): string => (mime.split(";", 1)[0] ?? "").trim().toLowerCase();

const isSafeBitmap = (type: string, mime: string): boolean =>
  type === "file" && SAFE_BITMAP_MIMES.has(normalizeMime(mime));

const parsePinnedVersion = (
  search: string,
): { mode: "latest" } | { mode: "pinned"; version: number } | { mode: "invalid" } => {
  const params = new URLSearchParams(search);
  const all = params.getAll("v");
  if (all.length === 0) return { mode: "latest" };
  if (all.length > 1) return { mode: "invalid" };
  const raw = all[0] ?? "";
  if (!/^[1-9]\d*$/.test(raw)) return { mode: "invalid" };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return { mode: "invalid" };
  return { mode: "pinned", version: parsed };
};

const getSafeBackTarget = (state: unknown): string => {
  if (state && typeof state === "object" && "from" in state) {
    const from = (state as { from?: unknown }).from;
    if (typeof from === "string" && from.startsWith("/") && !from.startsWith("//")) {
      return from;
    }
  }
  return "/artifacts";
};

interface ParsedTable {
  headers: string[];
  rows: string[][];
}

const parseCsvRows = (text: string): ParsedTable | null => {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const splitLine = (line: string): string[] => {
    const cells: string[] = [];
    let current = "";
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          quoted = !quoted;
        }
      } else if (ch === "," && !quoted) {
        cells.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  };
  const headers = splitLine(lines[0]!);
  if (headers.length < 2) return null;
  const rows = lines.slice(1).map(splitLine);
  return { headers, rows };
};

const parseDataTable = (text: string, mimeType: string): ParsedTable | null => {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (mimeType.includes("csv") || (!trimmed.startsWith("[") && !trimmed.startsWith("{"))) {
    return parseCsvRows(trimmed);
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const first = parsed[0];
      if (first && typeof first === "object" && !Array.isArray(first)) {
        const headers = Array.from(
          new Set(
            parsed.flatMap((row) =>
              row && typeof row === "object" && !Array.isArray(row) ? Object.keys(row) : [],
            ),
          ),
        );
        if (headers.length === 0) return null;
        const rows = parsed.map((row) => {
          const rec = (row ?? {}) as Record<string, unknown>;
          return headers.map((key) => {
            const val = rec[key];
            if (val === null || val === undefined) return "—";
            return typeof val === "object" ? JSON.stringify(val) : String(val);
          });
        });
        return { headers, rows };
      }
    }
  } catch {
    return null;
  }
  return null;
};

const formatJsonSafe = (text: string): string => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
};

const triggerDownload = (url: string, filename: string) => {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
};

const DataRenderer = ({ revision }: { revision: ArtifactRevision }) => {
  const [view, setView] = useState<"table" | "raw">("table");
  const table = useMemo(
    () =>
      revision.content_text ? parseDataTable(revision.content_text, revision.mime_type) : null,
    [revision.content_text, revision.mime_type],
  );
  if (!revision.content_text) {
    return <p className="text-sm text-muted-foreground">空</p>;
  }
  if (!table) {
    return (
      <pre className="overflow-x-auto rounded-xl bg-primary px-4 py-3 font-mono text-[13px] leading-5 text-primary-foreground">
        {formatJsonSafe(revision.content_text)}
      </pre>
    );
  }
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <SegmentedControl<"table" | "raw">
          aria-label="数据视图"
          value={view}
          onValueChange={(next) => {
            if (next) setView(next);
          }}
        >
          <SegmentedControlItem value="table">表格</SegmentedControlItem>
          <SegmentedControlItem value="raw">源码</SegmentedControlItem>
        </SegmentedControl>
      </div>
      {view === "table" ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px] tabular-nums">
            <thead>
              <tr>
                {table.headers.map((header) => (
                  <th
                    key={header}
                    className="border-b border-border-strong px-2.5 py-2 text-left font-medium whitespace-nowrap text-heading"
                  >
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {row.map((cell, cellIdx) => (
                    <td
                      key={`${rowIdx}-${cellIdx}`}
                      className="border-b border-border px-2.5 py-2 whitespace-nowrap text-foreground"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre className="overflow-x-auto rounded-xl bg-primary px-4 py-3 font-mono text-[13px] leading-5 text-primary-foreground">
          {formatJsonSafe(revision.content_text)}
        </pre>
      )}
    </div>
  );
};

const DownloadOnlyCard = ({
  revision,
  downloadUrl,
}: {
  revision: ArtifactRevision;
  downloadUrl: string;
}) => (
  <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-muted/65 px-4 py-4">
    <div className="flex min-w-0 items-center gap-3">
      <FileText size={20} className="shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <div className="truncate text-[14px] font-medium text-heading">{revision.title}</div>
        <div className="text-[12px] text-muted-foreground tabular-nums">
          {revision.mime_type} · {formatBytes(revision.size_bytes)}
        </div>
      </div>
    </div>
    <Button
      variant="secondary"
      size="sm"
      onClick={() => triggerDownload(downloadUrl, `${revision.title}-v${revision.version}`)}
    >
      <Download size={14} /> 下载文件
    </Button>
  </div>
);

const RevisionBody = ({
  revision,
  downloadUrl,
  cacheKeyPrefix,
  onCopyContent,
  zoomed = false,
}: {
  revision: ArtifactRevision;
  downloadUrl: string;
  cacheKeyPrefix: string;
  onCopyContent: () => void;
  zoomed?: boolean;
}) => {
  if (revision.type === "web") {
    if (revision.content_text === null) {
      return <DownloadOnlyCard revision={revision} downloadUrl={downloadUrl} />;
    }
    return (
      <ArtifactWebPreview
        cacheKey={`${cacheKeyPrefix}:${revision.artifact_id}@${revision.version}`}
        html={revision.content_text}
        title={revision.title}
        className={zoomed ? "h-[72vh] min-h-[420px]" : undefined}
      />
    );
  }
  if (revision.type === "document") {
    return <Markdown content={revision.content_text ?? ""} />;
  }
  if (revision.type === "code") {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-mono text-[11px] text-muted-foreground">
            {revision.language || revision.mime_type}
          </span>
          <Button variant="ghost" size="xs" onClick={onCopyContent}>
            <Copy size={12} /> 复制
          </Button>
        </div>
        <pre className="overflow-x-auto rounded-xl bg-primary px-4 py-3 font-mono text-[13px] leading-5 text-primary-foreground">
          {revision.content_text ?? ""}
        </pre>
      </div>
    );
  }
  if (revision.type === "data") {
    return <DataRenderer revision={revision} />;
  }
  if (isSafeBitmap(revision.type, revision.mime_type) && downloadUrl) {
    return (
      <img
        src={downloadUrl}
        alt={revision.title}
        referrerPolicy="no-referrer"
        className={cn("rounded-xl object-contain", zoomed ? "max-h-[75vh] w-full" : "max-h-[60vh]")}
      />
    );
  }
  return <DownloadOnlyCard revision={revision} downloadUrl={downloadUrl} />;
};

export const ArtifactDetailPage = () => {
  const { id = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);

  const versionState = useMemo(() => parsePinnedVersion(location.search), [location.search]);
  const pinnedVersion = versionState.mode === "pinned" ? versionState.version : null;
  const backTarget = getSafeBackTarget(location.state);

  const detail = useQuery({
    queryKey: ["artifact", id],
    queryFn: () => api.artifactDetail(id),
    enabled: Boolean(id && versionState.mode !== "invalid"),
  });

  const versionQuery = useQuery({
    queryKey: ["artifact", id, "version", pinnedVersion],
    queryFn: () => api.artifactVersion(id, pinnedVersion!),
    enabled: Boolean(id && versionState.mode === "pinned" && pinnedVersion !== null),
    staleTime: Infinity,
  });

  const remove = useMutation({
    mutationFn: () => api.deleteArtifact(id),
    onSuccess: async () => {
      setDeleteOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["artifacts"] });
      queryClient.removeQueries({ queryKey: ["artifact", id] });
      toast("交付已删除", "success");
      navigate("/artifacts", { replace: true });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  if (versionState.mode === "invalid") {
    return (
      <div className="h-full overflow-y-auto px-4 py-20 text-center md:px-5">
        <h1 className="text-lg font-medium text-heading">版本号不合法</h1>
        <Link
          to="/artifacts"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
        >
          返回交付列表
        </Link>
      </div>
    );
  }

  const isPinned = versionState.mode === "pinned";
  const initialLoading = isPinned ? versionQuery.isPending : detail.isPending;

  if (initialLoading) {
    return (
      <div className="flex h-full items-center justify-center py-20">
        <Spinner className="text-muted-foreground/50" />
      </div>
    );
  }

  if (isPinned && versionQuery.isError) {
    return (
      <div className="h-full overflow-y-auto px-4 py-20 text-center md:px-5">
        <h1 className="text-lg font-medium text-heading">交付版本不存在</h1>
        <Link
          to="/artifacts"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
        >
          返回交付列表
        </Link>
      </div>
    );
  }

  if (detail.isError || (!isPinned && !detail.data?.current_revision)) {
    return (
      <div className="h-full overflow-y-auto px-4 py-20 text-center md:px-5">
        <h1 className="text-lg font-medium text-heading">交付不存在</h1>
        <Link
          to="/artifacts"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
        >
          返回交付列表
        </Link>
      </div>
    );
  }

  const revision = isPinned ? versionQuery.data : detail.data?.current_revision;
  if (!revision) {
    return (
      <div className="h-full overflow-y-auto px-4 py-20 text-center md:px-5">
        <h1 className="text-lg font-medium text-heading">交付不存在</h1>
        <Link
          to="/artifacts"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
        >
          返回交付列表
        </Link>
      </div>
    );
  }

  const headVersion = detail.data?.artifact.current_version ?? null;
  const revisions = detail.data?.revisions ?? [];
  const displayedVersion = revision.version;
  const privatePath = `/artifacts/${encodeURIComponent(id)}?v=${displayedVersion}`;
  const downloadUrl = revision.download_url || api.artifactDownloadUrl(id, displayedVersion);
  const canCopyContent = revision.type !== "file" && revision.content_text !== null;
  const hasNewerHead = isPinned && headVersion !== null && headVersion !== displayedVersion;

  const copyContent = async () => {
    if (revision.content_text === null) return;
    try {
      await navigator.clipboard.writeText(revision.content_text);
      toast("已复制内容", "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  const copyPrivateLink = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${privatePath}`);
      toast("已复制链接", "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  const quoteToChat = () => {
    writePendingHandoff(
      mergePendingHandoff(readPendingHandoff(), [
        {
          id,
          kind: "artifact",
          preview: revision.title,
          version: displayedVersion,
        },
      ]),
    );
    if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) {
      navigate("/chat");
    }
  };

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            aria-label="返回"
            onClick={() => navigate(backTarget)}
            className="flex size-9 shrink-0 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
          >
            <ChevronLeft size={17} />
          </button>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {revisions.length > 0 && (
              <Select
                value={String(displayedVersion)}
                onValueChange={(next) => {
                  const parsed = Number(next);
                  if (Number.isSafeInteger(parsed) && parsed >= 1) {
                    const nextParams = new URLSearchParams(searchParams);
                    nextParams.set("v", String(parsed));
                    setSearchParams(nextParams);
                  }
                }}
              >
                <SelectTrigger aria-label="版本切换" className="font-mono tabular-nums">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {revisions.map((rev) => (
                    <SelectItem key={rev.id} value={String(rev.version)}>
                      v{rev.version}
                      {headVersion !== null && rev.version === headVersion ? " 当前" : ""} ·{" "}
                      {timeAgo(rev.created_at)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            <button
              type="button"
              aria-label="复制链接"
              onClick={() => void copyPrivateLink()}
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <Link2 size={15} />
            </button>

            <a
              href={privatePath}
              target="_blank"
              rel="noreferrer noopener"
              aria-label="新页打开"
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <ExternalLink size={15} />
            </a>

            <button
              type="button"
              aria-label="放大"
              onClick={() => setZoomOpen(true)}
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <Maximize2 size={14} />
            </button>

            <button
              type="button"
              aria-label="下载交付"
              onClick={() => triggerDownload(downloadUrl, `${revision.title}-v${displayedVersion}`)}
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <Download size={15} />
            </button>

            <Button variant="secondary" size="sm" onClick={() => setShareOpen(true)}>
              <Share2 size={13} /> 公开分享
            </Button>

            <Button variant="brand" size="sm" onClick={quoteToChat}>
              <Quote size={13} /> 引用进对话
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    aria-label="更多操作"
                    className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
                  >
                    <MoreHorizontal size={15} />
                  </button>
                }
              />
              <DropdownMenuContent align="end">
                {canCopyContent && (
                  <DropdownMenuItem value="copy" onSelect={() => void copyContent()}>
                    <Copy /> 复制内容
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  value="delete"
                  variant="destructive"
                  onSelect={() => setDeleteOpen(true)}
                >
                  <Trash2 /> 删除交付
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        {isPinned && (
          <div className="flex items-center justify-between gap-2 px-1 text-[12px] text-muted-foreground">
            <span className="tabular-nums">正在查看 v{displayedVersion}</span>
            {hasNewerHead && (
              <Link
                to={`/artifacts/${encodeURIComponent(id)}`}
                className="font-medium text-info hover:underline"
              >
                切换到最新 v{headVersion}
              </Link>
            )}
          </div>
        )}

        <article className="today-card rounded-[24px] p-5 wrap-anywhere">
          <h1 className="text-[18px] leading-7 font-medium text-heading">{revision.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn("size-1.5 rounded-full", artifactTypeDotClass(revision.type))}
              />
              {artifactTypeLabel(revision.type)}
            </span>
            <span className="font-mono">v{displayedVersion}</span>
            {revision.language && <span className="font-mono">{revision.language}</span>}
            <span>{revision.mime_type}</span>
            <span>{formatBytes(revision.size_bytes)}</span>
            <span>更新于 {timeAgo(revision.created_at)}</span>
            {revision.task_id && (
              <Link
                to={`/tasks/${encodeURIComponent(revision.task_id)}`}
                className="text-info hover:underline"
              >
                来源任务 ↗
              </Link>
            )}
            {revision.source_machine_path && (
              <span className="font-mono">{revision.source_machine_path}</span>
            )}
          </div>
          {revision.summary && (
            <p className="mt-2 text-[13px] leading-5 text-muted-foreground">{revision.summary}</p>
          )}

          <div className="mt-5">
            <RevisionBody
              revision={revision}
              downloadUrl={downloadUrl}
              cacheKeyPrefix="inline"
              onCopyContent={() => void copyContent()}
            />
          </div>
        </article>
      </div>

      <Modal
        open={zoomOpen}
        onClose={() => setZoomOpen(false)}
        title={`${revision.title} · v${displayedVersion}`}
        size="lg"
      >
        <RevisionBody
          revision={revision}
          downloadUrl={downloadUrl}
          cacheKeyPrefix="zoom"
          onCopyContent={() => void copyContent()}
          zoomed
        />
      </Modal>

      <ArtifactShareDialog
        artifactId={id}
        title={revision.title}
        version={displayedVersion}
        artifactType={revision.type}
        open={shareOpen}
        onOpenChange={setShareOpen}
      />

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="删除这份交付？"
        confirmLabel="删除"
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </div>
  );
};
