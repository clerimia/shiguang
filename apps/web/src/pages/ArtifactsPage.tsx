import type { ArtifactCategory } from "@shiguang/shared";
import { useQuery } from "@tanstack/react-query";
import { Layers, Search, X } from "lucide-react";
import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { EmptyState, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { artifactTypeDotClass, artifactTypeLabel, cn, timeAgo } from "../lib/utils";

type FilterValue = "all" | ArtifactCategory;

const FILTER_OPTIONS: Array<{ value: FilterValue; label: string }> = [
  { value: "all", label: "全部" },
  { value: "web", label: "网页" },
  { value: "document", label: "文档" },
  { value: "data", label: "数据" },
  { value: "image", label: "图片" },
  { value: "file", label: "文件" },
];

const SCROLL_STORAGE_PREFIX = "shiguang:artifacts-scroll:";

const parseCategory = (value: string | null): FilterValue => {
  switch (value) {
    case "web":
    case "document":
    case "data":
    case "image":
    case "file":
      return value;
    default:
      return "all";
  }
};

export const ArtifactsPage = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const filter = parseCategory(searchParams.get("category"));
  const initialQuery = searchParams.get("q") ?? "";
  const [searchOpen, setSearchOpen] = useState(Boolean(initialQuery));
  const [search, setSearch] = useState(initialQuery);
  const deferredSearch = useDeferredValue(search.trim());
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const restoredKeyRef = useRef<string | null>(null);
  const scrollKey = `${SCROLL_STORAGE_PREFIX}${filter}:${deferredSearch}`;
  const currentLocation = `${location.pathname}${location.search}`;

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  const setFilter = (next: FilterValue) => {
    const params = new URLSearchParams(searchParams);
    if (next === "all") params.delete("category");
    else params.set("category", next);
    setSearchParams(params, { replace: true });
  };

  const updateSearch = (value: string) => {
    setSearch(value);
    const params = new URLSearchParams(searchParams);
    const trimmed = value.trim();
    if (trimmed) params.set("q", trimmed);
    else params.delete("q");
    setSearchParams(params, { replace: true });
  };

  const closeSearch = () => {
    setSearchOpen(false);
    updateSearch("");
  };

  const query = useQuery({
    queryKey: ["artifacts", filter, deferredSearch],
    queryFn: () =>
      api.listArtifacts({
        ...(filter !== "all" ? { category: filter } : {}),
        ...(deferredSearch ? { q: deferredSearch } : {}),
        limit: 50,
      }),
  });

  const items = query.data?.items ?? [];

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || query.isPending || restoredKeyRef.current === scrollKey) return;
    restoredKeyRef.current = scrollKey;
    try {
      const saved = Number(sessionStorage.getItem(scrollKey));
      if (Number.isFinite(saved) && saved > 0) {
        el.scrollTop = saved;
      }
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, [query.isPending, scrollKey, items.length]);

  const persistScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    try {
      sessionStorage.setItem(scrollKey, String(el.scrollTop));
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  };

  return (
    <div
      ref={scrollRef}
      onScroll={persistScroll}
      className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4"
    >
      <div className="single-col space-y-4">
        <header className="flex items-center justify-between gap-2">
          <h1 className="text-[20px] leading-7 font-medium tracking-[-0.02em] text-heading">
            交付
          </h1>
          <button
            type="button"
            aria-label="搜索交付"
            aria-expanded={searchOpen}
            onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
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
              placeholder="搜索交付…"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
              onChange={(event) => updateSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") closeSearch();
              }}
            />
            {search && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => updateSearch("")}
                className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              >
                <X size={12} />
              </button>
            )}
            <button
              type="button"
              aria-label="关闭搜索"
              onClick={closeSearch}
              className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <X size={13} />
            </button>
          </div>
        )}

        <div className="no-scrollbar overflow-x-auto pb-0.5">
          <RadioChipGroup<FilterValue>
            aria-label="交付分类"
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
            title={deferredSearch || filter !== "all" ? "没有匹配交付" : "暂无交付"}
          />
        )}

        {items.length > 0 && (
          <div className="grid grid-cols-1 gap-3 @[560px]/panel:grid-cols-2">
            {items.map((item) => (
              <article
                key={item.id}
                className="today-card flex flex-col rounded-[20px] p-4 transition-colors hover:bg-white/95"
              >
                <Link
                  to={`/artifacts/${encodeURIComponent(item.id)}`}
                  state={{ from: currentLocation }}
                  onClick={persistScroll}
                  className="block min-w-0 flex-1"
                >
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        artifactTypeDotClass(item.type),
                      )}
                    />
                    <span>{artifactTypeLabel(item.type)}</span>
                    <span className="font-mono tabular-nums">v{item.current_version}</span>
                    <span className="ml-auto tabular-nums">{timeAgo(item.updated_at)}</span>
                  </div>
                  <h2 className="mt-1.5 line-clamp-2 text-[15px] leading-5 font-medium text-heading">
                    {item.title}
                  </h2>
                </Link>
                {item.task_id && (
                  <div className="mt-2.5">
                    <Link
                      to={`/tasks/${encodeURIComponent(item.task_id)}`}
                      className="text-[11px] text-muted-foreground transition-colors hover:text-heading"
                    >
                      来自任务 ↗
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
