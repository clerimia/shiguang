import { artifactCategory, type ArtifactRevision } from "@shiguang/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { api } from "../lib/api";
import { cn, formatBytes } from "../lib/utils";

interface ParsedTable {
  headers: string[];
  rows: string[][];
}

const parseCsvRows = (text: string): ParsedTable | null => {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2 || lines.length > 2000) return null;
  const splitLine = (line: string): string[] => {
    const cells: string[] = [];
    let current = "";
    let quoted = false;
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index]!;
      if (character === '"') {
        if (quoted && line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else quoted = !quoted;
      } else if (character === "," && !quoted) {
        cells.push(current.trim());
        current = "";
      } else current += character;
    }
    if (quoted) return [];
    cells.push(current.trim());
    return cells;
  };
  const headers = splitLine(lines[0]!);
  if (headers.length < 2 || headers.length * lines.length > 10000) return null;
  const rows = lines.slice(1).map(splitLine);
  return rows.every((row) => row.length === headers.length) ? { headers, rows } : null;
};

const parseDataTable = (text: string, mimeType: string): ParsedTable | null => {
  const trimmed = text.trim();
  if (mimeType.includes("csv") || (!trimmed.startsWith("[") && !trimmed.startsWith("{"))) {
    return parseCsvRows(trimmed);
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      !Array.isArray(parsed) ||
      parsed.length > 2000 ||
      !parsed.every((row) => row && typeof row === "object" && !Array.isArray(row))
    )
      return null;
    const headers = Array.from(new Set(parsed.flatMap((row) => Object.keys(row))));
    if (!headers.length || headers.length * parsed.length > 10000) return null;
    const rows = parsed.map((row) =>
      headers.map((key) => {
        const value: unknown = Object.hasOwn(row, key) ? row[key] : null;
        return value == null
          ? "—"
          : typeof value === "object"
            ? JSON.stringify(value)
            : String(value);
      }),
    );
    return { headers, rows };
  } catch {
    return null;
  }
};

const Source = ({ text, compact = false }: { text: string; compact?: boolean }) => (
  <pre
    className={cn(
      "overflow-auto font-mono text-[13px] leading-5 text-foreground",
      compact && "max-h-44 text-xs",
    )}
  >
    {compact && text.length > 480 ? `${text.slice(0, 480)}\n…` : text}
  </pre>
);

const DataPreview = ({ text, mime }: { text: string; mime: string }) => {
  const [view, setView] = useState<"table" | "raw">("table");
  const table = useMemo(() => parseDataTable(text, mime), [text, mime]);
  if (!table) return <Source text={text} />;
  return (
    <div className="space-y-3">
      <SegmentedControl<"table" | "raw">
        aria-label="数据视图"
        value={view}
        onValueChange={(next) => next && setView(next)}
      >
        <SegmentedControlItem value="table">表格</SegmentedControlItem>
        <SegmentedControlItem value="raw">源码</SegmentedControlItem>
      </SegmentedControl>
      {view === "table" ? (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] whitespace-nowrap tabular-nums">
            <thead>
              <tr>
                {table.headers.map((header, column) => (
                  <th key={column} className="px-2.5 py-2 text-left font-medium text-heading">
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, index) => (
                <tr key={index}>
                  {row.map((cell, column) => (
                    <td key={column} className="px-2.5 py-2 text-foreground">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Source text={text} />
      )}
    </div>
  );
};

const WebPreview = ({ html, title }: { html: string; title: string }) => {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const sentRef = useRef(false);

  useEffect(() => {
    sentRef.current = false;
    const send = () => {
      const frame = frameRef.current;
      if (!frame?.contentWindow || sentRef.current) return;
      sentRef.current = true;
      frame.contentWindow.postMessage({ type: "shiguang:artifact-preview", version: 1, html }, "*");
    };
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return;
      const data = event.data as { type?: string } | null;
      if (data?.type === "shiguang:preview-ready") send();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [html]);

  return (
    <iframe
      ref={frameRef}
      key={html.length + ":" + html.slice(0, 64)}
      src="/artifact-preview.html"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      title={title}
      className="block h-[65vh] w-full border-0"
      onLoad={() => {
        const frame = frameRef.current;
        if (!frame?.contentWindow || sentRef.current) return;
        sentRef.current = true;
        frame.contentWindow.postMessage(
          { type: "shiguang:artifact-preview", version: 1, html },
          "*",
        );
      }}
    />
  );
};

export const ArtifactPreview = ({
  revision,
  compact = false,
}: {
  revision: ArtifactRevision;
  compact?: boolean;
}) => {
  const { type, mime_type, content_text, artifact_id, version, title, size_bytes } = revision;
  if (artifactCategory(type, mime_type) === "image") {
    return (
      <img
        src={api.artifactDownloadUrl(artifact_id, version)}
        alt={title}
        className={cn("mx-auto max-w-full object-contain", compact && "max-h-48")}
      />
    );
  }
  if (type === "file" || content_text === null) {
    return (
      <p className="text-sm text-muted-foreground tabular-nums">
        {mime_type} · {formatBytes(size_bytes)}
      </p>
    );
  }
  if (!compact && type === "web") return <WebPreview html={content_text} title={title} />;
  if (!compact && type === "document") {
    return (
      <div className="prose-shiguang wrap-anywhere">
        <ReactMarkdown
          skipHtml
          remarkPlugins={[remarkGfm]}
          disallowedElements={["img"]}
          components={{
            a: ({ href, children }) => (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ),
          }}
        >
          {content_text}
        </ReactMarkdown>
      </div>
    );
  }
  if (!compact && type === "data") return <DataPreview text={content_text} mime={mime_type} />;
  return <Source text={content_text} compact={compact} />;
};
