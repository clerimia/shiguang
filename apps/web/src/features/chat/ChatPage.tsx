import type { TriggerType, UserMessage } from "@shiguang/shared";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";
import { useBootstrap } from "@/lib/auth";
import { useRealtime } from "@/lib/realtime";
import { useShellActions } from "@/lib/shell-actions";
import { cn, formatTime, groupByDay } from "@/lib/utils";
import { useChatHasWaitingTask, useChatHistoryQuery, useSendChatMutation } from "./chat-queries";
import { matchesMessageQuery } from "./chat-search";
import { buildChatTimeline, type TimelineItem } from "./chat-timeline";
import { ChatComposer } from "./ChatComposer";
import { ChatHeader } from "./ChatHeader";
import {
  artifactRefsFromHandoff,
  clearPendingHandoff,
  consumeChatDraft,
  handoffItemKey,
  readPendingHandoff,
  subscribeChatDraft,
  subscribePendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "./handoff";
import { MessageView } from "./MessageView";

const TRIGGER_LABEL: Record<TriggerType, string> = {
  user_message: "",
  moment_handoff: "拾光引用",
  background_task: "后台任务",
  routine_schedule: "定时任务",
  follow_up_timer: "定时触发",
  dreaming: "夜间整理",
  system: "系统",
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

  const history = useChatHistoryQuery();
  const hasWaiting = useChatHasWaitingTask();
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

  const send = useSendChatMutation({
    onOptimisticAdd: (message) => {
      setOptimistic((current) => [...current, message]);
      stickRef.current = true;
    },
    onOptimisticRemove: (tempId) => {
      setOptimistic((current) => current.filter((item) => item.id !== tempId));
    },
    onSentClear: () => {
      setText("");
      setHandoffItems([]);
    },
    onSendError: (message, restoreContent) => {
      setText(restoreContent);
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
    const artifactRefs = artifactRefsFromHandoff(handoffItems);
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
    const next = handoffItems.filter((item) => handoffItemKey(item) !== handoffItemKey(target));
    setHandoffItems(next);
    if (next.length === 0) clearPendingHandoff();
    else writePendingHandoff(next);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const canSend = Boolean(text.trim() || handoffItems.length > 0) && !send.isPending;
  const showExpandPanel = Boolean(shell?.isDesktop && shell.panelCollapsed);

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <ChatHeader
        companionName={companionName}
        hasWaiting={hasWaiting}
        online={online}
        isDesktop={Boolean(shell?.isDesktop)}
        showExpandPanel={showExpandPanel}
        searchOpen={searchOpen}
        searchQuery={searchQuery}
        deferredSearch={deferredSearch}
        matchCount={visibleTimeline.length}
        searchInputRef={searchInputRef}
        onOpenArtifacts={() => navigate("/artifacts")}
        onOpenProfile={() => shell?.openProfile()}
        onOpenSettings={() => shell?.openSettings()}
        onOpenRightPanel={() => shell?.openRightPanel()}
        onToggleSearch={() => setSearchOpen((prev) => !prev)}
        onSearchChange={setSearchQuery}
        onCloseSearch={() => setSearchOpen(false)}
      />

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

      <ChatComposer
        companionName={companionName}
        text={text}
        handoffItems={handoffItems}
        canSend={canSend}
        isSending={send.isPending}
        showJump={showJump}
        inputRef={inputRef}
        onTextChange={setText}
        onSubmit={submit}
        onJumpLatest={() => {
          stickRef.current = true;
          scrollRef.current?.scrollTo({
            top: scrollRef.current.scrollHeight,
            behavior: "smooth",
          });
        }}
        onRemoveHandoffItem={removeHandoffItem}
        onClearHandoff={removeHandoff}
        onNavigateWithPanel={(path) => {
          shell?.openRightPanel();
          navigate(path);
        }}
      />
    </div>
  );
};

export const ChatPage = () => <ChatPane />;
