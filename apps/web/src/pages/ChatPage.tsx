import {
  dedupeArtifactRefs,
  type ArtifactRef,
  type TriggerType,
  type UserMessage,
} from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Layers,
  ListPlus,
  PanelRightOpen,
  Plus,
  Search,
  Settings,
  Sun,
  X,
} from "lucide-react";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { MessageView } from "../components/MessageView";
import { useToast } from "../components/toast";
import { BotAvatar } from "../components/BotAvatar";
import { Spinner } from "../components/ui";
import { api, ApiRequestError } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { buildChatTimeline, type TimelineItem } from "../lib/chat-timeline";
import {
  clearPendingHandoff,
  consumeChatDraft,
  emitChatDraft,
  handoffItemKey,
  readPendingHandoff,
  subscribeChatDraft,
  subscribePendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "../lib/handoff";
import { useRealtime } from "../lib/realtime";
import { useShellActions } from "../lib/shell-actions";
import { cn, formatTime, groupByDay } from "../lib/utils";

const TRIGGER_LABEL: Record<TriggerType, string> = {
  user_message: "",
  moment_handoff: "拾光引用",
  background_task: "后台任务",
  routine_schedule: "定时任务",
  follow_up_timer: "定时触发",
  dreaming: "夜间整理",
  system: "系统",
};

const MODEL_UNAVAILABLE_REASONS = new Set([
  "not_configured",
  "auth_failed",
  "invalid_model",
  "insufficient_balance",
  "daily_limit",
  "rate_limited",
  "unavailable",
]);

const isModelUnavailableError = (error: unknown): boolean =>
  error instanceof ApiRequestError &&
  (error.code === "MODEL_UNAVAILABLE" ||
    error.status === 503 ||
    Boolean(error.reason && MODEL_UNAVAILABLE_REASONS.has(error.reason)));

const matchesMessageQuery = (item: TimelineItem, query: string): boolean => {
  if (!query) return true;
  if (item.kind === "user") {
    return item.message.content.toLowerCase().includes(query);
  }
  return item.message.parts.some((part) => {
    switch (part.type) {
      case "text":
      case "question":
        return part.text.toLowerCase().includes(query);
      case "task_status":
        return (
          part.title.toLowerCase().includes(query) || part.summary.toLowerCase().includes(query)
        );
      case "artifact":
        return (
          part.title.toLowerCase().includes(query) ||
          (part.summary?.toLowerCase().includes(query) ?? false)
        );
      case "briefing":
        return (
          part.highlights.some((line) => line.toLowerCase().includes(query)) ||
          part.pending_reminders.some((r) => r.title.toLowerCase().includes(query))
        );
      case "memory_update":
        return part.paths.some((p) => p.toLowerCase().includes(query));
      case "approval_request":
        return (
          part.tool_name.toLowerCase().includes(query) ||
          part.action_summary.toLowerCase().includes(query)
        );
    }
  });
};

const TypingDots = () => (
  <div className="flex items-center gap-1 py-1.5" aria-label="正在生成">
    {[0, 150, 300].map((delay) => (
      <span
        key={delay}
        className="size-1.5 animate-pulse rounded-full bg-muted-foreground/60"
        style={{ animationDelay: `${delay}ms` }}
      />
    ))}
  </div>
);

export const ChatPane = ({ draftRef }: { draftRef?: React.RefObject<string> }) => {
  const bootstrap = useBootstrap();
  const realtime = useRealtime();
  const shell = useShellActions();
  const { toast } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  useLayoutEffect(() => {
    if (draftRef?.current) setText(draftRef.current);
  }, [draftRef]);
  useEffect(() => {
    if (draftRef) draftRef.current = text;
  }, [draftRef, text]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearch = useDeferredValue(searchQuery.trim().toLowerCase());
  const [handoffItems, setHandoffItems] = useState<PendingHandoffItem[]>(() =>
    readPendingHandoff(),
  );
  const [optimistic, setOptimistic] = useState<UserMessage[]>([]);
  const [showJump, setShowJump] = useState(false);
  const [sendError, setSendError] = useState<{
    message: string;
    isModelUnavailable: boolean;
  } | null>(null);
  const stickRef = useRef(true);
  const initialScrollRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const history = useQuery({
    queryKey: ["chat"],
    queryFn: () => api.chatHistory({ limit: 100 }),
    refetchInterval: 8_000,
  });

  const tasksQuery = useQuery({
    queryKey: ["tasks"],
    queryFn: () => api.listTasks(),
    staleTime: 10_000,
  });

  const hasWaiting = (tasksQuery.data?.tasks ?? []).some((task) => task.status === "waiting");
  const companionName = bootstrap.data?.bot.name.trim() || "拾光";
  const online = realtime.status === "online";

  useEffect(() => {
    const syncHandoff = () => {
      setHandoffItems(readPendingHandoff());
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    const unsubHandoff = subscribePendingHandoff(syncHandoff);
    const unsubDraft = subscribeChatDraft((draft) => {
      setText(draft);
      requestAnimationFrame(() => inputRef.current?.focus());
    });
    return () => {
      unsubHandoff();
      unsubDraft();
    };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const draft = consumeChatDraft();
    if (draft) {
      setText(draft);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
    if (params.get("draft") === "1") {
      navigate("/chat", { replace: true });
    }
  }, [location.search, navigate]);

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      setSearchQuery("");
    }
  }, [searchOpen]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickRef.current = distance < 140;
    setShowJump(distance > 360);
  };

  const send = useMutation({
    mutationFn: async ({
      content,
      tempId,
      momentIds,
      threadIds,
      artifactRefs,
    }: {
      content: string;
      tempId: string;
      momentIds: string[];
      threadIds: string[];
      artifactRefs: ArtifactRef[];
    }) => {
      const result = await api.sendChat({
        ...(content ? { text: content } : {}),
        ...(momentIds.length > 0 ? { handoff_moment_ids: momentIds } : {}),
        ...(threadIds.length > 0 ? { handoff_thread_ids: threadIds } : {}),
        ...(artifactRefs.length > 0 ? { artifact_refs: artifactRefs } : {}),
        channel: "web",
        client_event_id: crypto.randomUUID(),
      });
      return { result, tempId };
    },
    onMutate: ({ content, tempId, momentIds, threadIds, artifactRefs }) => {
      setSendError(null);
      const display =
        content ||
        (artifactRefs.length > 0
          ? `想和你聊聊这 ${artifactRefs.length} 份交付。`
          : threadIds.length > 0
            ? `想和你聊聊这 ${threadIds.length} 条线索。`
            : `想和你聊聊这 ${momentIds.length} 条记录。`);
      setOptimistic((current) => [
        ...current,
        {
          id: tempId,
          session_id: "main",
          channel: "web",
          content: display,
          turn_id: null,
          created_at: new Date().toISOString(),
        },
      ]);
      stickRef.current = true;
    },
    onSuccess: async (_data, variables) => {
      setSendError(null);
      setText("");
      setHandoffItems([]);
      clearPendingHandoff();
      await queryClient.invalidateQueries({ queryKey: ["chat"] });
      void queryClient.invalidateQueries({ queryKey: ["stream"] });
      setOptimistic((current) => current.filter((item) => item.id !== variables.tempId));
    },
    onError: (error, variables) => {
      setOptimistic((current) => current.filter((item) => item.id !== variables.tempId));
      setText((current) => (current.trim() ? current : variables.content));
      const message = error instanceof Error ? error.message : "发送失败";
      setSendError({
        message,
        isModelUnavailable: isModelUnavailableError(error),
      });
      toast(message, "error");
    },
  });

  const timeline = useMemo<TimelineItem[]>(() => {
    const data = history.data;
    if (!data) return [];
    return buildChatTimeline([...data.user_messages, ...optimistic], data.messages);
  }, [history.data, optimistic]);

  const visibleTimeline = useMemo(
    () =>
      deferredSearch
        ? timeline.filter((item) => matchesMessageQuery(item, deferredSearch))
        : timeline,
    [timeline, deferredSearch],
  );

  const groups = useMemo(() => groupByDay(visibleTimeline), [visibleTimeline]);
  const last = timeline.at(-1);
  const waiting =
    !deferredSearch &&
    (send.isPending ||
      (last?.kind === "user" && Date.now() - Date.parse(last.created_at) < 120_000));

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !history.data || deferredSearch) return;
    if (!initialScrollRef.current) {
      initialScrollRef.current = true;
      stickRef.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
      return;
    }
    if (!stickRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [history.data, timeline.length, waiting, handoffItems.length, deferredSearch]);

  const submit = () => {
    const content = text.trim();
    const momentIds = handoffItems.filter((item) => item.kind === "moment").map((item) => item.id);
    const threadIds = handoffItems.filter((item) => item.kind === "thread").map((item) => item.id);
    const rawArtifacts = handoffItems.filter((item) => item.kind === "artifact");
    if (
      rawArtifacts.some(
        (item) =>
          typeof item.version !== "number" ||
          !Number.isSafeInteger(item.version) ||
          item.version < 1,
      )
    ) {
      const message = "交付引用缺少版本号，请重新选择";
      setSendError({ message, isModelUnavailable: false });
      toast(message, "error");
      return;
    }
    const artifactRefs = dedupeArtifactRefs(
      rawArtifacts.map((item) => ({
        artifact_id: item.id,
        version: item.version!,
      })),
    );
    if (
      (!content && momentIds.length === 0 && threadIds.length === 0 && artifactRefs.length === 0) ||
      send.isPending
    ) {
      return;
    }
    send.mutate({
      content,
      tempId: `temp_${crypto.randomUUID()}`,
      momentIds,
      threadIds,
      artifactRefs,
    });
  };

  const removeHandoff = () => {
    setHandoffItems([]);
    clearPendingHandoff();
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const removeHandoffItem = (target: PendingHandoffItem) => {
    const targetKey = handoffItemKey(target);
    const next = handoffItems.filter((item) => handoffItemKey(item) !== targetKey);
    setHandoffItems(next);
    if (next.length === 0) clearPendingHandoff();
    else writePendingHandoff(next);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const canSend = Boolean(text.trim() || handoffItems.length > 0) && !send.isPending;
  const showExpandPanel = Boolean(shell?.isDesktop && shell.panelCollapsed);

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <header className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-2.5 bg-gradient-to-b from-background/95 via-background/70 to-transparent px-3 pt-3 pb-5 sm:px-4">
        <div className="single-col grid grid-cols-[1fr_auto_1fr] items-start gap-2">
          <div className="pointer-events-auto min-w-0 justify-self-start pt-1">
            {!shell?.isDesktop && (
              <button
                type="button"
                aria-label="交付"
                onClick={() => navigate("/artifacts")}
                className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
              >
                <Layers size={16} />
              </button>
            )}
          </div>

          <button
            type="button"
            aria-label={`打开${companionName}主页`}
            onClick={() => shell?.openProfile()}
            className="pointer-events-auto flex flex-col items-center justify-self-center rounded-2xl px-2 py-0.5 transition-transform outline-none hover:scale-[1.03] focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="relative flex size-11 items-center justify-center rounded-full border border-glass-border bg-white shadow-md">
              <BotAvatar
                avatar={bootstrap.data?.bot.avatar}
                avatarUrl={bootstrap.data?.bot.avatar_url}
                name={companionName}
                size={42}
              />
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
              onClick={() => setSearchOpen((prev) => !prev)}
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
              onClick={() => shell?.openSettings()}
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <Settings size={16} />
            </button>
            {showExpandPanel && (
              <button
                type="button"
                aria-label="展开右侧面板"
                onClick={() => shell?.openRightPanel()}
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
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearchOpen(false);
              }}
            />
            {deferredSearch && (
              <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                {visibleTimeline.length} 条
              </span>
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
      </header>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={cn(
          "scroll-pad-island min-h-0 flex-1 overflow-y-auto px-3 sm:px-4",
          searchOpen ? "pt-36" : "pt-24",
        )}
      >
        <div className="single-col space-y-6">
          {history.isPending && (
            <div className="flex justify-center py-16">
              <Spinner className="text-muted-foreground/60" />
            </div>
          )}

          {!history.isPending && deferredSearch && visibleTimeline.length === 0 && (
            <p className="py-16 text-center text-sm text-muted-foreground">没有匹配的聊天记录</p>
          )}

          {groups.map((group) => (
            <section key={group.key}>
              <div className="py-2 text-center">
                <span className="text-[11px] leading-[14px] text-muted-foreground">
                  {group.label}
                </span>
              </div>
              <div className="space-y-4">
                {group.items.map((item) =>
                  item.kind === "user" ? (
                    <div key={`user:${item.id}`} className="flex justify-end">
                      <div className="max-w-[82%] min-w-0">
                        <div className="rounded-[20px] rounded-br-[6px] bg-bubble-user px-3.5 py-2.5 text-[14px] leading-5 whitespace-pre-wrap text-foreground">
                          {item.message.content}
                        </div>
                        <div className="mt-1 flex items-center justify-end gap-1.5 pr-1 text-[11px] leading-[14px] text-muted-foreground tabular-nums">
                          <span>{formatTime(item.message.created_at)}</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div key={`assistant:${item.id}`} className="flex justify-start">
                      <div className="max-w-[92%] min-w-0">
                        <div className="rounded-[18px] rounded-bl-[6px] bg-bubble-assistant px-4 py-3 shadow-soft">
                          <MessageView message={item.message} />
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-1 text-[11px] leading-[14px] text-muted-foreground tabular-nums">
                          <span>{formatTime(item.message.created_at)}</span>
                          {TRIGGER_LABEL[item.message.lineage.trigger_type] && (
                            <span>· {TRIGGER_LABEL[item.message.lineage.trigger_type]}</span>
                          )}
                          <span>· 内容由 AI 生成</span>
                        </div>
                      </div>
                    </div>
                  ),
                )}
              </div>
            </section>
          ))}

          {waiting && (
            <div className="flex justify-start">
              <div className="rounded-[18px] rounded-bl-[6px] bg-bubble-assistant px-4 py-2.5 shadow-soft">
                <TypingDots />
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="floating-composer-wrap px-3 sm:px-4">
        <div className="single-col relative">
          {showJump && (
            <Button
              variant="secondary"
              size="xs"
              className="pointer-events-auto absolute -top-9 left-1/2 -translate-x-1/2 shadow-md"
              onClick={() => {
                stickRef.current = true;
                scrollRef.current?.scrollTo({
                  top: scrollRef.current.scrollHeight,
                  behavior: "smooth",
                });
              }}
            >
              <ArrowDown size={12} /> 回到最新
            </Button>
          )}

          {sendError && (
            <div
              role="alert"
              className="floating-island pointer-events-auto mb-2 flex items-center gap-2 rounded-2xl px-3 py-2 text-[12px] text-destructive"
            >
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-destructive" />
              <span className="min-w-0 flex-1 truncate">{sendError.message}</span>
              {sendError.isModelUnavailable && (
                <Link
                  to="/settings?section=model"
                  className="shrink-0 font-medium text-info hover:underline"
                >
                  前往模型设置
                </Link>
              )}
              <button
                type="button"
                aria-label="关闭错误提示"
                onClick={() => setSendError(null)}
                className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading"
              >
                <X size={11} />
              </button>
            </div>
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
                      onClick={() => removeHandoffItem(item)}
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
                  onClick={removeHandoff}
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
                  onSelect={() => {
                    shell?.openRightPanel();
                    navigate("/tasks?new=task");
                  }}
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
                <DropdownMenuItem
                  value="stream"
                  onSelect={() => {
                    shell?.openRightPanel();
                    navigate("/stream");
                  }}
                >
                  <Sun /> 查看拾光
                </DropdownMenuItem>
                <DropdownMenuItem
                  value="artifacts"
                  onSelect={() => {
                    shell?.openRightPanel();
                    navigate("/artifacts");
                  }}
                >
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
              onSubmit={submit}
              placeholder={handoffItems.length > 0 ? "想聊什么？" : `和${companionName}聊天`}
              className="max-h-36 min-h-9 flex-1 resize-none border-0 bg-transparent px-1 py-2 text-[14px] leading-5 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
              onChange={(event) => setText(event.target.value)}
            />

            <button
              type="button"
              aria-label="发送"
              disabled={!canSend}
              onClick={submit}
              className={cn(
                "flex size-9 shrink-0 items-center justify-center rounded-full transition-all focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                canSend
                  ? "bg-composer-send text-white hover:brightness-110"
                  : "bg-secondary text-muted-foreground/50",
              )}
            >
              {send.isPending ? <Spinner /> : <ArrowUp size={17} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export const ChatPage = () => <ChatPane />;
