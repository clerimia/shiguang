import { Plus, Sparkles } from "lucide-react";
import {
  StreamSelectionClear,
  StreamSelectionSelectAll,
  StreamSelectionToolbar,
} from "@/components/StreamSelection";
import { Button } from "@/components/ui/button";

export interface StreamSelectionBarProps {
  selectedCount: number;
  onBatchHandoff: () => void;
  onOpenNewMoment: () => void;
}

export function StreamSelectionBar({
  selectedCount,
  onBatchHandoff,
  onOpenNewMoment,
}: StreamSelectionBarProps) {
  return (
    <>
      <StreamSelectionToolbar className="pointer-events-none absolute inset-x-3 bottom-[calc(var(--composer-bottom)+0.25rem)] z-20 flex justify-center sm:inset-x-4">
        <div className="floating-island pointer-events-auto flex animate-rise items-center gap-2 rounded-full py-1.5 pr-1.5 pl-4">
          <span
            role="status"
            aria-live="polite"
            className="text-xs font-medium text-heading tabular-nums"
          >
            已选 {selectedCount} 条
          </span>
          <StreamSelectionSelectAll className="inline-flex h-7 items-center rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-heading">
            全选
          </StreamSelectionSelectAll>
          <StreamSelectionClear className="inline-flex h-7 items-center rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-heading">
            清空
          </StreamSelectionClear>
          <Button variant="default" size="sm" onClick={onBatchHandoff}>
            <Sparkles size={12} /> 和拾光聊聊
          </Button>
        </div>
      </StreamSelectionToolbar>

      {/* 右下角仅保留单个圆形 ＋ 悬浮按钮 */}
      {selectedCount === 0 && (
        <div className="pointer-events-none absolute right-4 bottom-[calc(var(--composer-bottom)+0.25rem)] z-20">
          <button
            type="button"
            aria-label="记下一刻"
            title="记下一刻 (N)"
            onClick={onOpenNewMoment}
            className="pointer-events-auto flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-float transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <Plus size={20} />
          </button>
        </div>
      )}
    </>
  );
}
