import type { OutboxCard, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, Send, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { OutboxCardView } from "../components/OutboxCardView";
import { useToast } from "../components/toast";
import { LogoMark, Spinner, StatusDot } from "../components/ui";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { clearPendingHandoff, readPendingHandoff, type PendingHandoffItem } from "../lib/handoff";
import { useRealtime } from "../lib/realtime";
import { formatTime, groupByDay } from "../lib/utils";

type TimelineItem =
  | { kind: "user"; id: string; created_at: string; message: UserMessage }
  | { kind: "assistant"; id: string; created_at: string; card: OutboxCard };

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

  const history = useQuery({
    queryKey: ["chat"],
    queryFn: () => api.chatHistory({ limit: 100 }),
    refetchInterval: 8_000,
  });

  const companionName = bootstrap.data?.companion.name.trim() || "拾光";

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
    const userMessages = [...data.user_messages, ...optimistic];
    const seen = new Set<string>();
    const items: TimelineItem[] = [];
    for (const message of userMessages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      items.push({
        kind: "user",
        id: message.id,
        created_at: message.created_at,
        message,
      });
    }
    for (const card of data.messages) {
      items.push({ kind: "assistant", id: card.id, created_at: card.created_at, card });
    }
    return items.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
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
    <div>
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
                        {formatTime(item.created_at)}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div key={`card:${item.id}`} className="flex gap-3">
                    <div className="mt-0.5 shrink-0">
                      <LogoMark size={26} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex items-baseline gap-2">
                        <span className="text-[13px] font-medium text-heading/80">
                          {companionName}
                        </span>
                        <span className="text-[11px] text-muted-foreground/45">
                          {formatTime(item.created_at)}
                        </span>
                      </div>
                      {item.card.render_type === "text_bubble" ? (
                        <div className="py-1">
                          <OutboxCardView card={item.card} />
                        </div>
                      ) : (
                        <OutboxCardView card={item.card} />
                      )}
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

      <div className="fixed inset-x-0 bottom-24 z-30 px-4 sm:px-6 md:bottom-5">
        <div className="relative mx-auto w-full max-w-[720px]">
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
          <div className="glass-panel-strong rounded-[26px] p-2 shadow-float">
            <Textarea
              ref={inputRef}
              value={text}
              rows={2}
              placeholder={handoffItems.length > 0 ? "想聊什么？" : `和${companionName}说点什么…`}
              className="max-h-40 min-h-14 resize-none border-0 bg-transparent px-3 py-2 text-[14px] leading-6 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
            <div className="flex justify-end px-2 pt-1">
              <Button
                size="icon"
                className="size-9 rounded-full"
                aria-label="发送"
                disabled={(!text.trim() && handoffItems.length === 0) || send.isPending}
                onClick={submit}
              >
                {send.isPending ? <Spinner /> : <Send size={15} />}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
