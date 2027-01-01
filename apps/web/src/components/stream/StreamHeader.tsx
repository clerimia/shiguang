import type { MomentAttachmentKind, Tag } from "@shiguang/shared/moments";
import { CalendarDays, Search, SlidersHorizontal, Tag as TagIcon, X } from "lucide-react";
import { useState } from "react";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  hasActiveStreamFilters,
  KIND_LABEL,
  KIND_OPTIONS,
  type ActivePill,
} from "@/lib/moment-stream/stream-query";
import { dayHeaderWithDate } from "@/lib/stream-helpers";
import { cn, dayKey } from "@/lib/utils";

export interface StreamHeaderProps {
  search: string;
  onSearchChange: (value: string) => void;
  isFetching: boolean;
  pill: ActivePill;
  onPillChange: (next: ActivePill) => void;
  selectedDate: string | null;
  onSelectedDateChange: (next: string | null) => void;
  kindFilter: MomentAttachmentKind | "all";
  onKindFilterChange: (next: MomentAttachmentKind | "all") => void;
  seenDates: Set<string>;
  tags: Tag[];
  onOpenTagManage: () => void;
}

export function StreamHeader({
  search,
  onSearchChange,
  isFetching,
  pill,
  onPillChange,
  selectedDate,
  onSelectedDateChange,
  kindFilter,
  onKindFilterChange,
  seenDates,
  tags,
  onOpenTagManage,
}: StreamHeaderProps) {
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);

  const hasFilters = hasActiveStreamFilters(selectedDate, kindFilter);

  return (
    <header className="relative z-20 shrink-0 px-3 pt-2.5 pb-2 sm:px-4">
      <div className="single-col space-y-2.5">
        {/* 第 1 行：玻璃搜索胶囊 + 日历 + 筛选 */}
        <div className="flex items-center gap-2">
          <div className="glass-panel-strong flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full px-3.5">
            <Search size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              value={search}
              placeholder="搜索拾光…"
              aria-label="搜索拾光"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-heading outline-none placeholder:text-muted-foreground/75"
              onChange={(event) => onSearchChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") onSearchChange("");
              }}
            />
            {isFetching && pill.kind !== "threads" && (
              <Spinner className="size-3.5 shrink-0 text-muted-foreground/60" />
            )}
            {search && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => onSearchChange("")}
                className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label="按日期筛选"
                  className={cn(
                    "glass-panel-strong flex size-10 shrink-0 items-center justify-center rounded-full text-heading transition-colors hover:bg-white",
                    (calendarOpen || Boolean(selectedDate)) && "text-brand",
                  )}
                >
                  <CalendarDays size={16} />
                </button>
              }
            />
            <PopoverContent align="end" sideOffset={8} className="w-[268px] p-3">
              <Calendar
                mode="single"
                deselectable
                value={selectedDate}
                markedDates={seenDates}
                onValueChange={(next) => {
                  onSelectedDateChange(typeof next === "string" ? next : null);
                  if (pill.kind === "threads") onPillChange({ kind: "all" });
                  setCalendarOpen(false);
                }}
              />
              <div className="mt-1 flex items-center justify-between border-t border-border pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    onSelectedDateChange(dayKey(new Date().toISOString()));
                    if (pill.kind === "threads") onPillChange({ kind: "all" });
                    setCalendarOpen(false);
                  }}
                >
                  今天
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!selectedDate}
                  onClick={() => {
                    onSelectedDateChange(null);
                    setCalendarOpen(false);
                  }}
                >
                  清除
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          <Popover open={filterOpen} onOpenChange={setFilterOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label="筛选"
                  className={cn(
                    "glass-panel-strong flex size-10 shrink-0 items-center justify-center rounded-full text-heading transition-colors hover:bg-white",
                    (filterOpen || kindFilter !== "all") && "text-brand",
                  )}
                >
                  <SlidersHorizontal size={16} />
                </button>
              }
            />
            <PopoverContent align="end" sideOffset={8} className="w-[228px] space-y-3 p-3">
              <div className="flex flex-wrap gap-1.5">
                {KIND_OPTIONS.map((option) => {
                  const active = kindFilter === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        onKindFilterChange(option.value);
                        if (pill.kind === "threads") onPillChange({ kind: "all" });
                        setFilterOpen(false);
                      }}
                      className={cn(
                        "rounded-full px-2.5 py-1 text-xs transition-colors",
                        active
                          ? "bg-primary font-medium text-primary-foreground"
                          : "bg-muted text-heading hover:bg-secondary",
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <div className="border-t border-border pt-2">
                <Button
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start"
                  onClick={() => {
                    setFilterOpen(false);
                    onOpenTagManage();
                  }}
                >
                  <TagIcon size={13} /> 管理标签
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        </div>

        {/* 第 2 行：单条可横滑分类胶囊 */}
        <nav
          aria-label="拾光分类"
          className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          <button
            type="button"
            aria-pressed={pill.kind === "all"}
            onClick={() => onPillChange({ kind: "all" })}
            className={cn(
              "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
              pill.kind === "all"
                ? "bg-primary font-medium text-primary-foreground"
                : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
            )}
          >
            全部
          </button>
          <button
            type="button"
            aria-pressed={pill.kind === "pinned"}
            onClick={() => onPillChange({ kind: "pinned" })}
            className={cn(
              "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
              pill.kind === "pinned"
                ? "bg-primary font-medium text-primary-foreground"
                : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
            )}
          >
            置顶
          </button>
          <button
            type="button"
            aria-pressed={pill.kind === "threads"}
            onClick={() => onPillChange({ kind: "threads" })}
            className={cn(
              "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
              pill.kind === "threads"
                ? "bg-primary font-medium text-primary-foreground"
                : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
            )}
          >
            线索
          </button>
          {tags.map((tag) => {
            const active = pill.kind === "tag" && pill.name === tag.name;
            return (
              <button
                key={tag.id}
                type="button"
                aria-pressed={active}
                onClick={() => onPillChange({ kind: "tag", name: tag.name })}
                className={cn(
                  "h-8 shrink-0 rounded-full px-3.5 text-xs whitespace-nowrap transition-colors",
                  active
                    ? "bg-primary font-medium text-primary-foreground"
                    : "border border-glass-border bg-white/60 text-muted-foreground hover:bg-white/90 hover:text-heading",
                )}
              >
                #{tag.name}
              </button>
            );
          })}
        </nav>

        {/* 已激活的日期与附件类型筛选标签 */}
        {hasFilters && pill.kind !== "threads" && (
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedDate && (
              <button
                type="button"
                onClick={() => onSelectedDateChange(null)}
                className="glass-panel-strong inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-heading"
              >
                <span>{dayHeaderWithDate(selectedDate)}</span>
                <X size={11} className="text-muted-foreground" />
              </button>
            )}
            {kindFilter !== "all" && (
              <button
                type="button"
                onClick={() => onKindFilterChange("all")}
                className="glass-panel-strong inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-heading"
              >
                <span>{KIND_LABEL[kindFilter]}</span>
                <X size={11} className="text-muted-foreground" />
              </button>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
