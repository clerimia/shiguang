import { ArrowDown, ArrowUp, CalendarClock, Layers, ListPlus, Plus, Sun, X } from "lucide-react";
import type { RefObject } from "react";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { emitChatDraft, handoffItemKey, type PendingHandoffItem } from "./handoff";

interface ChatComposerProps {
  companionName: string;
  text: string;
  handoffItems: PendingHandoffItem[];
  canSend: boolean;
  isSending: boolean;
  showJump: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onTextChange: (value: string) => void;
  onSubmit: () => void;
  onJumpLatest: () => void;
  onRemoveHandoffItem: (item: PendingHandoffItem) => void;
  onClearHandoff: () => void;
  onNavigateWithPanel: (path: string) => void;
}

export const ChatComposer = ({
  companionName,
  text,
  handoffItems,
  canSend,
  isSending,
  showJump,
  inputRef,
  onTextChange,
  onSubmit,
  onJumpLatest,
  onRemoveHandoffItem,
  onClearHandoff,
  onNavigateWithPanel,
}: ChatComposerProps) => (
  <div className="floating-composer-wrap px-3 sm:px-4">
    <div className="single-col relative">
      {showJump && (
        <Button
          variant="secondary"
          size="xs"
          className="pointer-events-auto absolute -top-9 left-1/2 -translate-x-1/2 shadow-md"
          onClick={onJumpLatest}
        >
          <ArrowDown size={12} /> 回到最新
        </Button>
      )}

      {handoffItems.length > 0 && (
        <div className="floating-island pointer-events-auto mb-2 flex flex-wrap items-center gap-1.5 rounded-2xl px-3 py-2">
          <span className="h-4 w-0.5 shrink-0 rounded-full bg-warm" aria-hidden="true" />
          {handoffItems.map((item) => {
            const label =
              item.kind === "artifact"
                ? `${item.preview || "交付"}${item.version ? ` v${item.version}` : ""}`
                : item.kind === "thread"
                  ? `线索 · ${item.preview || "未命名"}`
                  : item.preview || "拾光记录";
            return (
              <span
                key={handoffItemKey(item)}
                className="inline-flex max-w-[220px] items-center gap-1 rounded-full bg-secondary/80 px-2.5 py-1 text-xs text-heading"
              >
                <span className="truncate">{label}</span>
                <button
                  type="button"
                  aria-label={`移除引用：${label}`}
                  onClick={() => onRemoveHandoffItem(item)}
                  className="flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/10 hover:text-heading"
                >
                  <X size={10} />
                </button>
              </span>
            );
          })}
          {handoffItems.length > 1 && (
            <Button
              variant="ghost"
              size="xs"
              aria-label="移除引用"
              className="ml-auto h-6 px-2 text-[11px] text-muted-foreground"
              onClick={onClearHandoff}
            >
              清空
            </Button>
          )}
        </div>
      )}

      <div className="floating-island pointer-events-auto flex items-end gap-2 rounded-[26px] p-1.5">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label="快捷入口"
                className="flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary/80 text-foreground transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <Plus size={17} />
              </button>
            }
          />
          <DropdownMenuContent side="top" align="start" sideOffset={10} className="min-w-44">
            <DropdownMenuItem
              value="new-task"
              onSelect={() => onNavigateWithPanel("/tasks?new=task")}
            >
              <ListPlus /> 新建任务
            </DropdownMenuItem>
            <DropdownMenuItem
              value="routine-setup"
              onSelect={() => {
                emitChatDraft("帮我安排一个定时任务：");
              }}
            >
              <CalendarClock /> 安排定时任务
            </DropdownMenuItem>
            <DropdownMenuItem value="stream" onSelect={() => onNavigateWithPanel("/stream")}>
              <Sun /> 查看拾光
            </DropdownMenuItem>
            <DropdownMenuItem value="artifacts" onSelect={() => onNavigateWithPanel("/artifacts")}>
              <Layers /> 查看交付
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Textarea
          ref={inputRef}
          value={text}
          rows={1}
          autoResize
          submitShortcut="mod+enter"
          onSubmit={onSubmit}
          placeholder={handoffItems.length > 0 ? "想聊什么？" : `和${companionName}聊天`}
          className="max-h-36 min-h-9 flex-1 resize-none border-0 bg-transparent px-1 py-2 text-[14px] leading-5 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
          onChange={(event) => onTextChange(event.target.value)}
        />

        <button
          type="button"
          aria-label="发送"
          disabled={!canSend}
          onClick={onSubmit}
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-full transition-all focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            canSend
              ? "bg-composer-send text-white hover:brightness-110"
              : "bg-secondary text-muted-foreground/50",
          )}
        >
          {isSending ? <Spinner /> : <ArrowUp size={17} />}
        </button>
      </div>
    </div>
  </div>
);
