import type { ArtifactRevision } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Copy, Download, FileText, MoreHorizontal, Quote, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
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
import { Markdown } from "../components/Markdown";
import { useToast } from "../components/toast";
import { ConfirmDialog, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { mergePendingHandoff, readPendingHandoff, writePendingHandoff } from "../lib/handoff";
import { DESKTOP_MEDIA_QUERY } from "../lib/shell-actions";
import { artifactTypeDotClass, artifactTypeLabel, cn, formatBytes, timeAgo } from "../lib/utils";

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

const triggerDownload = (
  url: string,
  filename: string,
  contentText: string | null,
  mime: string,
) => {
  if (contentText !== null && !url) {
    const blob = new Blob([contentText], { type: mime });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(objectUrl);
    return;
  }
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

export const ArtifactDetailPage = () => {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const detail = useQuery({
    queryKey: ["artifact", id],
    queryFn: () => api.artifactDetail(id),
    enabled: Boolean(id),
  });

  const artifact = detail.data?.artifact;
  const activeVersion = selectedVersion ?? artifact?.current_version ?? null;
  const viewingOlder = Boolean(
    artifact && activeVersion !== null && activeVersion !== artifact.current_version,
  );

  const versionQuery = useQuery({
    queryKey: ["artifact", id, "version", activeVersion],
    queryFn: () => api.artifactVersion(id, activeVersion!),
    enabled: Boolean(id && viewingOlder && activeVersion !== null),
  });

  const remove = useMutation({
    mutationFn: () => api.deleteArtifact(id),
    onSuccess: async () => {
      setDeleteOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["artifacts"] });
      toast("产出物已删除", "success");
      navigate("/artifacts", { replace: true });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  if (detail.isPending) {
    return (
      <div className="flex h-full items-center justify-center py-20">
        <Spinner className="text-muted-foreground/50" />
      </div>
    );
  }

  if (detail.isError || !detail.data || !artifact) {
    return (
      <div className="h-full overflow-y-auto px-4 py-20 text-center md:px-5">
        <h1 className="text-lg font-medium text-heading">产出物不存在</h1>
        <Link
          to="/artifacts"
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
        >
          返回产出物列表
        </Link>
      </div>
    );
  }

  const revision = viewingOlder ? versionQuery.data : detail.data.current_revision;
  const revisions = detail.data.revisions;
  const downloadUrl = api.artifactDownloadUrl(
    artifact.id,
    activeVersion ?? artifact.current_version,
  );
  const canCopy = Boolean(revision?.content_text && artifact.type !== "file");

  const copyContent = async () => {
    if (!revision?.content_text) return;
    try {
      await navigator.clipboard.writeText(revision.content_text);
      toast("已复制内容", "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  const quoteToChat = () => {
    writePendingHandoff(
      mergePendingHandoff(readPendingHandoff(), [
        {
          id: artifact.id,
          kind: "artifact",
          preview: artifact.title,
          version: activeVersion ?? artifact.current_version,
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
          <Link
            to="/artifacts"
            aria-label="返回"
            className="flex size-9 shrink-0 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
          >
            <ChevronLeft size={17} />
          </Link>

          <div className="flex flex-wrap items-center gap-2">
            {revisions.length > 0 && (
              <Select
                value={String(activeVersion ?? artifact.current_version)}
                onValueChange={(next) => {
                  const parsed = Number(next);
                  if (!Number.isNaN(parsed)) {
                    setSelectedVersion(parsed === artifact.current_version ? null : parsed);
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
                      {rev.version === artifact.current_version ? " 当前" : ""} ·{" "}
                      {timeAgo(rev.created_at)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            <button
              type="button"
              aria-label="下载产出物"
              onClick={() =>
                triggerDownload(
                  revision?.download_url || downloadUrl,
                  artifact.title,
                  revision?.content_text ?? null,
                  revision?.mime_type ?? artifact.mime_type,
                )
              }
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <Download size={15} />
            </button>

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
                {canCopy && (
                  <DropdownMenuItem value="copy" onSelect={() => void copyContent()}>
                    <Copy /> 复制内容
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  value="delete"
                  variant="destructive"
                  onSelect={() => setDeleteOpen(true)}
                >
                  <Trash2 /> 删除产出物
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        {viewingOlder && (
          <div className="flex items-center justify-between gap-2 px-1 text-[12px] text-muted-foreground">
            <span className="tabular-nums">正在查看 v{activeVersion}</span>
            <Button variant="ghost" size="xs" onClick={() => setSelectedVersion(null)}>
              回到最新
            </Button>
          </div>
        )}

        <article className="today-card rounded-[24px] p-5 wrap-anywhere">
          <h1 className="text-[18px] leading-7 font-medium text-heading">{artifact.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn("size-1.5 rounded-full", artifactTypeDotClass(artifact.type))}
              />
              {artifactTypeLabel(artifact.type)}
            </span>
            <span className="font-mono">v{activeVersion ?? artifact.current_version}</span>
            <span>更新于 {timeAgo(revision?.created_at ?? artifact.updated_at)}</span>
            {artifact.task_id && (
              <Link
                to={`/tasks/${encodeURIComponent(artifact.task_id)}`}
                className="text-info hover:underline"
              >
                来源任务 ↗
              </Link>
            )}
            {artifact.source_machine_path && (
              <span className="font-mono">{artifact.source_machine_path}</span>
            )}
          </div>

          <div className="mt-5">
            {viewingOlder && versionQuery.isPending ? (
              <div className="flex justify-center py-12">
                <Spinner className="text-muted-foreground/50" />
              </div>
            ) : !revision ? (
              <p className="py-8 text-center text-sm text-muted-foreground">暂无内容</p>
            ) : artifact.type === "document" ? (
              <Markdown content={revision.content_text ?? ""} />
            ) : artifact.type === "code" ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {artifact.language || revision.mime_type}
                  </span>
                  <Button variant="ghost" size="xs" onClick={() => void copyContent()}>
                    <Copy size={12} /> 复制
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-xl bg-primary px-4 py-3 font-mono text-[13px] leading-5 text-primary-foreground">
                  {revision.content_text ?? ""}
                </pre>
              </div>
            ) : artifact.type === "data" ? (
              <DataRenderer revision={revision} />
            ) : revision.mime_type.startsWith("image/") &&
              (revision.download_url || downloadUrl) ? (
              <img
                src={revision.download_url || downloadUrl}
                alt={artifact.title}
                className="max-h-[60vh] rounded-xl object-contain"
              />
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-muted/65 px-4 py-4">
                <div className="flex min-w-0 items-center gap-3">
                  <FileText size={20} className="shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="truncate text-[14px] font-medium text-heading">
                      {artifact.title}
                    </div>
                    <div className="text-[12px] text-muted-foreground tabular-nums">
                      {revision.mime_type} · {formatBytes(revision.size_bytes)}
                    </div>
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    triggerDownload(
                      revision.download_url || downloadUrl,
                      artifact.title,
                      null,
                      revision.mime_type,
                    )
                  }
                >
                  <Download size={14} /> 下载文件
                </Button>
              </div>
            )}
          </div>
        </article>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="删除这份产出物？"
        confirmLabel="删除"
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </div>
  );
};
