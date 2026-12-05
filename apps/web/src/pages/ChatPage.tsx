import type { OutboxMessage, TriggerType, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, Send, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MessageView } from "../components/MessageView";
import { useToast } from "../components/toast";
import { LogoMark, Spinner, StatusDot } from "../components/ui";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { clearPendingHandoff, readPendingHandoff, type PendingHandoffItem } from "../lib/handoff";
import { useRealtime } from "../lib/realtime";
import { useImeComposition } from "../lib/use-ime-composition";
import { formatTime, groupByDay } from "../lib/utils";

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

const TypingDots = () => (
  <div className="flex items-center gap-1 py-1.5" aria-label="正在生成">
    {[0, 150, 300].map((delay) => (
      <span
        key={delay}
        className="size-1.5 animate-bounce rounded-full bg-muted-foreground/50"
        style={{ animationDelay: `${delay}ms` }}
      />
    ))}
  </div>
);

export const ChatPage = () => {
  const bootstrap = useBootstrap();
  const realtime = useRealtime();
  const { toast } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [handoffItems, setHandoffItems] = useState<PendingHandoffItem[]>(() =>
    readPendingHandoff(),
  );
  const [optimistic, setOptimistic] = useState<UserMessage[]>([]);
  const [showJump, setShowJump] = useState(false);
  const stickRef = useRef(true);
  const initialScrollRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const { compositionProps, isImeKeyEvent } = useImeComposition();

  const history = useQuery({
    queryKey: ["chat"],
    queryFn: () => api.chatHistory({ limit: 100 }),
    refetchInterval: 8_000,
  });

  const companionName = bootstrap.data?.companion.name.trim() || "拾光";

  useLayoutEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(Math.max(element.scrollHeight, 40), 160)}px`;
  }, [text]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("draft") !== "1") return;
    const draft = sessionStorage.getItem("shiguang:chat-draft");
    if (draft) {
      setText(draft);
      sessionStorage.removeItem("shiguang:chat-draft");
      requestAnimationFrame(() => inputRef.current?.focus());
    }
    navigate("/chat", { replace: true });
  }, [location.search, navigate]);

  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement;
      const distance = doc.scrollHeight - window.scrollY - window.innerHeight;
      stickRef.current = distance < 180;
      setShowJump(distance > 480);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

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
      await queryClient.invalidateQueries({ queryKey: ["chat"] });
      void queryClient.invalidateQueries({ queryKey: ["corridor"] });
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

  const groups = useMemo(() => groupByDay(timeline), [timeline]);
  const last = timeline.at(-1);
  const waiting =
    send.isPending || (last?.kind === "user" && Date.now() - Date.parse(last.created_at) < 120_000);

  // 首次进入直接落到最新，避免从顶部平滑滑下；之后的新消息仍平滑跟随
  useLayoutEffect(() => {
    if (!history.data) return;
    const bottom = document.documentElement.scrollHeight;
    if (!initialScrollRef.current) {
      initialScrollRef.current = true;
      stickRef.current = true;
      window.scrollTo({ top: bottom, behavior: "instant" });
      return;
    }
    if (!stickRef.current) return;
    window.scrollTo({ top: bottom, behavior: "smooth" });
  }, [history.data, timeline.length, waiting, handoffItems.length]);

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

  return (
    <div className="flex min-h-[calc(100dvh-18rem)] flex-col md:min-h-[calc(100dvh-14rem)]">
      <header className="mb-6 flex items-center gap-3">
        <LogoMark size={26} />
        <span className="text-[15px] font-semibold text-heading">{companionName}</span>
        <StatusDot online={realtime.status === "online"} />
      </header>

      <div className="space-y-8">
        {history.isPending && (
          <div className="flex justify-center py-16">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}

        {groups.map((group) => (
          <section key={group.key}>
            <div className="pt-6 pb-1">
              <span className="text-[11px] tracking-[0.14em] text-muted-foreground/60 uppercase">
                {group.label}
              </span>
            </div>
            <div className="space-y-6">
              {group.items.map((item) =>
                item.kind === "user" ? (
                  <div key={`user:${item.id}`} className="flex justify-end">
                    <div className="max-w-[84%]">
                      <div className="rounded-[20px] rounded-br-[6px] bg-white/80 px-4 py-3 text-[14px] leading-6 whitespace-pre-wrap text-foreground">
                        {item.message.content}
                      </div>
                      <div className="mt-1 pr-1 text-right text-[11px] text-muted-foreground/45">
                        {formatTime(item.message.created_at)}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div key={`assistant:${item.id}`} className="flex gap-3">
                    <div className="mt-0.5 shrink-0">
                      <LogoMark size={26} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex items-baseline gap-2">
                        <span className="text-[13px] font-medium text-heading/80">
                          {companionName}
                        </span>
                        <span className="text-[11px] text-muted-foreground/45">
                          {formatTime(item.message.created_at)}
                        </span>
                        {TRIGGER_LABEL[item.message.lineage.trigger_type] && (
                          <span className="text-[11px] text-muted-foreground/40">
                            {TRIGGER_LABEL[item.message.lineage.trigger_type]}
                          </span>
                        )}
                      </div>
                      <MessageView message={item.message} />
                    </div>
                  </div>
                ),
              )}
            </div>
          </section>
        ))}

        {waiting && (
          <div className="flex gap-3">
            <div className="mt-0.5 shrink-0">
              <LogoMark size={26} />
            </div>
            <TypingDots />
          </div>
        )}
      </div>

      <div className="sticky bottom-24 z-30 mt-auto pt-6 md:bottom-4">
        <div className="relative w-full">
          {showJump && (
            <Button
              variant="secondary"
              size="xs"
              className="absolute -top-11 left-1/2 -translate-x-1/2 shadow-float"
              onClick={() => {
                stickRef.current = true;
                window.scrollTo({
                  top: document.documentElement.scrollHeight,
                  behavior: "smooth",
                });
              }}
            >
              <ArrowDown size={12} /> 回到最新
            </Button>
          )}
          {handoffItems.length > 0 && (
            <div className="mb-1 flex items-center gap-3 px-1 py-1">
              <span className="h-8 w-0.5 shrink-0 rounded-full bg-warm" />
              <div className="min-w-0 flex-1 truncate text-[12px] leading-5 text-foreground/70">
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
          <div className="rounded-[20px] border border-white/60 bg-white/80 p-1.5 shadow-float backdrop-blur-xl">
            <div className="flex items-end gap-1">
              <Textarea
                ref={inputRef}
                value={text}
                rows={1}
                placeholder={handoffItems.length > 0 ? "想聊什么？" : `和${companionName}聊天`}
                className="max-h-40 min-h-9 flex-1 resize-none overflow-hidden border-0 bg-transparent px-3 py-1.5 text-[14px] leading-6 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
                onChange={(event) => setText(event.target.value)}
                {...compositionProps}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || isImeKeyEvent(event)) return;
                  event.preventDefault();
                  submit();
                }}
              />
              <Button
                size="icon-sm"
                className="mb-0.5 rounded-full"
                aria-label="发送"
                disabled={(!text.trim() && handoffItems.length === 0) || send.isPending}
                onClick={submit}
              >
                {send.isPending ? <Spinner /> : <Send size={14} />}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
