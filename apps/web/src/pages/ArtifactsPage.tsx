import { useQuery } from "@tanstack/react-query";
import { Layers, Search, X } from "lucide-react";
import { useDeferredValue, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { EmptyState, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { artifactPath, type ArtifactCategory } from "../lib/artifact-api";
import { queryKeys } from "../lib/query-keys";
import { artifactTypeDotClass, artifactTypeLabel, cn, formatBytes, timeAgo } from "../lib/utils";

type FilterValue = ArtifactCategory | "all";

const FILTER_OPTIONS: Array<{ value: FilterValue; label: string }> = [
  { value: "all", label: "全部" },
  { value: "web", label: "网页" },
  { value: "document", label: "文档" },
  { value: "data", label: "数据" },
  { value: "image", label: "图片" },
  { value: "file", label: "文件" },
];

const typeLabel = (type: string): string => (type === "web" ? "网页" : artifactTypeLabel(type));

export const ArtifactsPage = () => {
  const [filter, setFilter] = useState<FilterValue>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search.trim());
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (searchOpen) requestAnimationFrame(() => searchInputRef.current?.focus());
    else setSearch("");
  }, [searchOpen]);

  const query = useQuery({
    queryKey: [...queryKeys.artifacts, filter, deferredSearch],
    queryFn: () =>
      api.listArtifacts({
        ...(filter === "all" ? {} : { category: filter }),
        q: deferredSearch || undefined,
        limit: 50,
      }),
  });
  const items = query.data?.items ?? [];

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col space-y-4">
        <header className="flex items-center justify-between gap-2">
          <h1 className="text-[20px] leading-7 font-medium tracking-[-0.02em] text-heading">
            交付
          </h1>
          <button
            type="button"
            aria-label="鎼滅储交付"
            aria-expanded={searchOpen}
            onClick={() => setSearchOpen((prev) => !prev)}
            className={cn(
              "flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white",
              (searchOpen || Boolean(deferredSearch)) && "bg-white text-brand",
            )}
          >
            <Search size={15} />
          </button>
        </header>

        {searchOpen && (
          <div className="flex h-10 w-full animate-fade items-center gap-2 rounded-full border border-glass-border bg-white/90 px-3.5 shadow-float backdrop-blur-xl">
            <Search size={14} className="shrink-0 text-muted-foreground" />
            <input
              ref={searchInputRef}
              value={search}
              placeholder="鎼滅储交付"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearchOpen(false);
              }}
            />
            {search && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setSearch("")}
                className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              >
                <X size={12} />
              </button>
            )}
            <button
              type="button"
              aria-label="关闭搜索"
              onClick={() => setSearchOpen(false)}
              className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <X size={13} />
            </button>
          </div>
        )}

        <div className="no-scrollbar overflow-x-auto pb-0.5">
          <RadioChipGroup<FilterValue>
            aria-label="交付类型"
            value={filter}
            options={FILTER_OPTIONS}
            onChange={(next) => {
              if (next) setFilter(next);
            }}
          />
        </div>

        {query.isPending && (
          <div className="flex justify-center py-16">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}

        {!query.isPending && items.length === 0 && (
          <EmptyState
            icon={<Layers size={26} />}
            title={deferredSearch || filter !== "all" ? "娌℃湁鍖归厤交付" : "鏆傛棤交付"}
          />
        )}

        {items.length > 0 && (
          <div className="grid grid-cols-1 gap-3 @[560px]/panel:grid-cols-2">
            {items.map((item) => (
              <article
                key={item.id}
                className="today-card flex flex-col rounded-[20px] p-4 transition-colors hover:bg-white/95"
              >
                <Link to={artifactPath(item.id)} className="block min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        artifactTypeDotClass(item.type),
                      )}
                    />
                    <span>{typeLabel(item.type)}</span>
                    <span className="font-mono tabular-nums">v{item.current_version}</span>
                    <span className="ml-auto tabular-nums">{timeAgo(item.updated_at)}</span>
                  </div>
                  <h2 className="mt-1.5 line-clamp-2 text-[15px] leading-5 font-medium text-heading">
                    {item.title}
                  </h2>
                  <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-muted-foreground">
                    {item.type === "file"
                      ? `${item.mime_type} 路 ${formatBytes(item.size_bytes)}`
                      : item.summary || item.mime_type}
                  </p>
                </Link>
                {item.task_id && (
                  <div className="mt-2.5">
                    <Link
                      to={`/tasks/${encodeURIComponent(item.task_id)}`}
                      className="text-[11px] text-muted-foreground transition-colors hover:text-heading"
                    >
                      来自任务 →
                    </Link>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
