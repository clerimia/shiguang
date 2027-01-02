import { Layers, PanelRightOpen, Search, Settings, X } from "lucide-react";
import type { RefObject } from "react";
import { LogoMark } from "@/components/ui";
import { cn } from "@/lib/utils";

interface ChatHeaderProps {
  companionName: string;
  hasWaiting: boolean;
  online: boolean;
  isDesktop: boolean;
  showExpandPanel: boolean;
  searchOpen: boolean;
  searchQuery: string;
  deferredSearch: string;
  matchCount: number;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onOpenArtifacts: () => void;
  onOpenProfile: () => void;
  onOpenSettings: () => void;
  onOpenRightPanel: () => void;
  onToggleSearch: () => void;
  onSearchChange: (value: string) => void;
  onCloseSearch: () => void;
}

export const ChatHeader = ({
  companionName,
  hasWaiting,
  online,
  isDesktop,
  showExpandPanel,
  searchOpen,
  searchQuery,
  deferredSearch,
  matchCount,
  searchInputRef,
  onOpenArtifacts,
  onOpenProfile,
  onOpenSettings,
  onOpenRightPanel,
  onToggleSearch,
  onSearchChange,
  onCloseSearch,
}: ChatHeaderProps) => (
  <header className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-2.5 bg-gradient-to-b from-background/95 via-background/70 to-transparent px-3 pt-3 pb-5 sm:px-4">
    <div className="single-col grid grid-cols-[1fr_auto_1fr] items-start gap-2">
      <div className="pointer-events-auto min-w-0 justify-self-start pt-1">
        {!isDesktop && (
          <button
            type="button"
            aria-label="交付"
            onClick={onOpenArtifacts}
            className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
          >
            <Layers size={16} />
          </button>
        )}
      </div>

      <button
        type="button"
        aria-label={`打开${companionName}主页`}
        onClick={onOpenProfile}
        className="pointer-events-auto flex flex-col items-center justify-self-center rounded-2xl px-2 py-0.5 transition-transform outline-none hover:scale-[1.03] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="relative flex size-11 items-center justify-center rounded-full border border-glass-border bg-white shadow-md">
          <LogoMark size={24} />
          <span
            aria-label={hasWaiting ? "有待确认事项" : online ? "实时连接正常" : "实时连接断开"}
            className={cn(
              "absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-white",
              hasWaiting
                ? "bg-warning"
                : online
                  ? "animate-breathe bg-success"
                  : "bg-muted-foreground/40",
            )}
          />
        </span>
        <span className="mt-1 block text-[12px] font-medium text-heading">{companionName}</span>
      </button>

      <div className="pointer-events-auto flex items-center gap-2 justify-self-end pt-1">
        <button
          type="button"
          aria-label="搜索聊天记录"
          onClick={onToggleSearch}
          className={cn(
            "flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white",
            searchOpen && "bg-white text-heading",
          )}
        >
          <Search size={16} />
        </button>
        <button
          type="button"
          aria-label="助手设置"
          onClick={onOpenSettings}
          className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
        >
          <Settings size={16} />
        </button>
        {showExpandPanel && (
          <button
            type="button"
            aria-label="展开右侧面板"
            onClick={onOpenRightPanel}
            className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
          >
            <PanelRightOpen size={16} />
          </button>
        )}
      </div>
    </div>

    {searchOpen && (
      <div className="pointer-events-auto mx-auto flex h-10 w-full max-w-[420px] animate-fade items-center gap-2 rounded-full border border-glass-border bg-white/90 px-3.5 shadow-float backdrop-blur-xl">
        <Search size={14} className="shrink-0 text-muted-foreground" />
        <input
          ref={searchInputRef}
          value={searchQuery}
          placeholder="搜索对话…"
          className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") onCloseSearch();
          }}
        />
        {deferredSearch && (
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {matchCount} 条
          </span>
        )}
        <button
          type="button"
          aria-label="关闭搜索"
          onClick={onCloseSearch}
          className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <X size={13} />
        </button>
      </div>
    )}
  </header>
);
