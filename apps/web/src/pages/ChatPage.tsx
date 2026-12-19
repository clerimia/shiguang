import type { OutboxMessage, TriggerType, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Check,
  ChevronDown,
  ListPlus,
  PanelRightOpen,
  Plus,
  Search,
  Settings,
  Sun,
  X,
} from "lucide-react";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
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
import { LogoMark, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { useBootstrap, useSelfBootstrap } from "../lib/auth";
import { scopedKey, useCare } from "../lib/care";
import {
  clearPendingHandoff,
  consumeChatDraft,
  readPendingHandoff,
  subscribeChatDraft,
  subscribePendingHandoff,
  type PendingHandoffItem,
} from "../lib/handoff";
import { useRealtime } from "../lib/realtime";
import { useShellActions } from "../lib/shell-actions";
import { cn, formatTime, groupByDay } from "../lib/utils";

type TimelineItem =
  | { kind: "user"; id: string; created_at: string; message: UserMessage }
  | { kind: "assistant"; id: string; created_at: string; message: OutboxMessage };

const TRIGGER_LABEL: Record<TriggerType, string> = {
  user_message: "",
  corridor_handoff: "回廊移交",
  background_task: "后台任务",
  routine_schedule: "周期任务",
  follow_up_timer: "跟进闹钟",
  dreaming: "夜间整理",
  system: "系统",
};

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
      case "briefing":
        return (
          part.highlights.some((line) => line.toLowerCase().includes(query)) ||
          part.pending_reminders.some((r) => r.title.toLowerCase().includes(query))
        );
      case "memory_update":
        return part.paths.some((p) => p.toLowerCase().includes(query));
      case "approval_request":
        return part.tool_name.toLowerCase().includes(query);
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
  const selfBootstrap = useSelfBootstrap();
  const bootstrap = useBootstrap();
  const { careMemberId, viewMemberId, isCareView, careMember, setCareMember } = useCare();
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
  const stickRef = useRef(true);
  const initialScrollRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const history = useQuery({
    queryKey: scopedKey("chat", viewMemberId),
    queryFn: () => api.chatHistory({ limit: 100 }),
    refetchInterval: 8_000,
  });

  const companionName = bootstrap.data?.companion.name.trim() || "拾光";
  const online = realtime.status === "online";
  const showCareSwitcher =
    selfBootstrap.data?.me.role === "admin" && selfBootstrap.data.deployment_mode === "household";
  const otherMembers = useMemo(
    () =>
      (selfBootstrap.data?.members ?? []).filter(
        (member) => member.id !== selfBootstrap.data?.me.id,
      ),
    [selfBootstrap.data],
  );

  useEffect(() => {
    setOptimistic([]);
    setSearchOpen(false);
    setSearchQuery("");
    setShowJump(false);
    stickRef.current = true;
    initialScrollRef.current = false;
  }, [viewMemberId]);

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
      handoffIds,
    }: {
      content: string;
      tempId: string;
      handoffIds: string[];
    }) => {
      const result = await api.sendChat({
        ...(content ? { text: content } : {}),
        ...(handoffIds.length > 0 ? { handoff_root_ids: handoffIds } : {}),
        client_event_id: crypto.randomUUID(),
      });
      return { result, tempId };
    },
    onMutate: ({ content, tempId, handoffIds }) => {
      const display = content || `想和你聊聊这 ${handoffIds.length} 条回廊记录。`;
      setOptimistic((current) => [
        ...current,
        {
          id: tempId,
          session_id: "main",
          content: display,
          turn_id: null,
          created_at: new Date().toISOString(),
        },
      ]);
      stickRef.current = true;
    },
    onSuccess: async (_data, variables) => {
      setText("");
      setHandoffItems([]);
      clearPendingHandoff();
      await queryClient.invalidateQueries({ queryKey: scopedKey("chat", viewMemberId) });
      void queryClient.invalidateQueries({ queryKey: scopedKey("corridor", viewMemberId) });
      setOptimistic((current) => current.filter((item) => item.id !== variables.tempId));
    },
    onError: (error, variables) => {
      setOptimistic((current) => current.filter((item) => item.id !== variables.tempId));
      setText(variables.content);
      toast(error instanceof Error ? error.message : "发送失败", "error");
    },
  });

  const timeline = useMemo<TimelineItem[]>(() => {
    const data = history.data;
    if (!data) return [];
    const userMessages = [...data.user_messages, ...optimistic].sort(
      (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
    );
    const byTurn = new Map<string, OutboxMessage[]>();
    for (const message of data.messages) {
      const turn = message.lineage.turn_id;
      const list = byTurn.get(turn) ?? [];
      list.push(message);
      byTurn.set(turn, list);
    }
    const items: TimelineItem[] = [];
    const placed = new Set<string>();
    const seen = new Set<string>();
    for (const message of userMessages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      items.push({
        kind: "user",
        id: message.id,
        created_at: message.created_at,
        message,
      });
      const turn = message.turn_id;
      if (!turn) continue;
      for (const record of byTurn.get(turn) ?? []) {
        placed.add(record.id);
        items.push({
          kind: "assistant",
          id: record.id,
          created_at: record.created_at,
          message: record,
        });
      }
    }
    const leftovers = data.messages
      .filter((message) => !placed.has(message.id))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    for (const record of leftovers) {
      items.push({
        kind: "assistant",
        id: record.id,
        created_at: record.created_at,
        message: record,
      });
    }
    return items;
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
    const handoffIds = handoffItems.map((item) => item.id);
    if ((!content && handoffIds.length === 0) || send.isPending) return;
    send.mutate({ content, tempId: `temp_${crypto.randomUUID()}`, handoffIds });
  };

  const removeHandoff = () => {
    setHandoffItems([]);
    clearPendingHandoff();
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const canSend = Boolean(text.trim() || handoffItems.length > 0) && !send.isPending;
  const showExpandPanel = Boolean(shell?.isDesktop && shell.panelCollapsed);

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <header className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-2.5 bg-gradient-to-b from-background/95 via-background/70 to-transparent px-3 pt-3 pb-5 sm:px-4">
        <div className="single-col grid grid-cols-[1fr_auto_1fr] items-start gap-2">
          <div className="pointer-events-auto min-w-0 justify-self-start pt-1">
            {showCareSwitcher && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label="切换视角"
                      className="pointer-events-auto inline-flex h-9 max-w-[124px] items-center gap-1.5 rounded-full border border-glass-border bg-white/80 px-3 text-[13px] font-medium text-heading shadow-soft backdrop-blur-md transition-colors hover:bg-white focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:max-w-[160px]"
                    >
                      {isCareView && (
                        <span className="size-2 shrink-0 rounded-full bg-warm" aria-hidden="true" />
                      )}
                      <span className="truncate">
                        {isCareView ? (careMember?.display_name ?? "成员") : "我"}
                      </span>
                      <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
                    </button>
                  }
                />
                <DropdownMenuContent align="start" sideOffset={8} className="min-w-48">
                  <DropdownMenuItem
                    value="self"
                    onSelect={() => setCareMember(null)}
                    className="justify-between"
                  >
                    <span>我</span>
                    {!isCareView && <Check size={14} className="text-brand" />}
                  </DropdownMenuItem>
                  {otherMembers.map((member) => {
                    const canSwitch = member.status === "active" && member.care_visible;
                    const disabledReason =
                      member.status === "invited"
                        ? "待登录"
                        : member.status === "disabled"
                          ? "已停用"
                          : "已关闭协管";
                    return (
                      <DropdownMenuItem
                        key={member.id}
                        value={member.id}
                        disabled={!canSwitch}
                        onSelect={() => setCareMember(member.id)}
                        className="justify-between"
                      >
                        <span className="truncate">{member.display_name}</span>
                        {careMemberId === member.id ? (
                          <Check size={14} className="text-brand" />
                        ) : !canSwitch ? (
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {disabledReason}
                          </span>
                        ) : null}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>

          <button
            type="button"
            aria-label={`打开${companionName}主页`}
            onClick={() => shell?.openProfile()}
            className="pointer-events-auto flex flex-col items-center justify-self-center rounded-2xl px-2 py-0.5 transition-transform outline-none hover:scale-[1.03] focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="relative flex size-11 items-center justify-center rounded-full border border-glass-border bg-white shadow-md">
              <LogoMark size={24} />
              <span
                aria-label={online ? "实时连接正常" : "实时连接断开"}
                className={cn(
                  "absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-white",
                  online ? "animate-breathe bg-success" : "bg-muted-foreground/40",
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
                        <div className="mt-1 pr-1 text-right text-[11px] leading-[14px] text-muted-foreground">
                          {formatTime(item.message.created_at)}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div key={`assistant:${item.id}`} className="flex justify-start">
                      <div className="max-w-[92%] min-w-0">
                        <div className="rounded-[18px] rounded-bl-[6px] bg-bubble-assistant px-4 py-3 shadow-soft">
                          <MessageView message={item.message} />
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 pl-1 text-[11px] leading-[14px] text-muted-foreground">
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

          {!isCareView && handoffItems.length > 0 && (
            <div className="floating-island pointer-events-auto mb-2 flex items-center gap-2.5 rounded-2xl px-3.5 py-2">
              <span className="h-5 w-0.5 shrink-0 rounded-full bg-warm" />
              <div className="min-w-0 flex-1 truncate text-xs text-foreground/80">
                {handoffItems[0]?.preview || "回廊记录"}
                {handoffItems.length > 1 ? ` +${handoffItems.length - 1}` : ""}
              </div>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="移除回廊引用"
                onClick={removeHandoff}
              >
                <X size={13} />
              </Button>
            </div>
          )}

          {isCareView ? (
            <div className="floating-island pointer-events-auto mx-auto flex h-11 w-fit items-center gap-2.5 rounded-full px-4 text-[13px] font-medium">
              <span className="size-2 shrink-0 rounded-full bg-warm" aria-hidden="true" />
              <span className="text-muted-foreground">仅查看</span>
              <span className="text-border-strong" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                onClick={() => setCareMember(null)}
                className="text-heading transition-colors hover:text-brand"
              >
                返回我的
              </button>
            </div>
          ) : (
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
                      shell?.openRightPanel();
                      navigate("/routines/setup");
                    }}
                  >
                    <CalendarClock /> 安排定时任务
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    value="corridor"
                    onSelect={() => {
                      shell?.openRightPanel();
                      navigate("/corridor");
                    }}
                  >
                    <Sun /> 查看回廊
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
          )}
        </div>
      </div>
    </div>
  );
};

export const ChatPage = () => <ChatPane />;
