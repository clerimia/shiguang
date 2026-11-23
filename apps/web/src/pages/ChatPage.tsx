import type { OutboxCard, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, BookOpen, Send, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { OutboxCardView } from "../components/OutboxCardView";
import { useToast } from "../components/toast";
import { EmptyState, LogoMark, PageHeader, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { useRealtime } from "../lib/realtime";
import { cn, formatTime, groupByDay } from "../lib/utils";

type TimelineItem =
  | { kind: "user"; id: string; created_at: string; message: UserMessage }
  | { kind: "assistant"; id: string; created_at: string; card: OutboxCard };

const SUGGESTIONS = [
  "帮我回顾一下这周在回廊里记下的东西，有哪些值得继续推进？",
  "把最近悬而未决的事情整理成三个下一步。",
  "从现在开始，帮我留意关于产品方向的想法。",
];

const TypingDots = () => (
  <div className="flex items-center gap-1 py-1">
    {[0, 150, 300].map((delay) => (
      <span
        key={delay}
        className="size-1.5 animate-bounce rounded-full bg-ink-faint"
        style={{ animationDelay: `${delay}ms` }}
      />
    ))}
    <span className="ml-2 text-[11px] text-ink-faint">拾光正在整理…</span>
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
  const [optimistic, setOptimistic] = useState<UserMessage[]>([]);
  const [showJump, setShowJump] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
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
    mutationFn: async ({ content, tempId }: { content: string; tempId: string }) => {
      const result = await api.sendChat({
        text: content,
        client_event_id: crypto.randomUUID(),
      });
      return { result, tempId };
    },
    onMutate: ({ content, tempId }) => {
      setOptimistic((current) => [
        ...current,
        {
          id: tempId,
          session_id: "main",
          content,
          created_at: new Date().toISOString(),
        },
      ]);
      stickRef.current = true;
    },
    onSuccess: async (_data, variables) => {
      setText("");
      await queryClient.invalidateQueries({ queryKey: ["chat"] });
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

  useEffect(() => {
    if (stickRef.current) endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [timeline.length, waiting]);

  const submit = () => {
    const content = text.trim();
    if (!content || send.isPending) return;
    send.mutate({ content, tempId: `temp_${crypto.randomUUID()}` });
  };

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        eyebrow="Continuous Thread"
        title="主对话"
        description={`与 ${companionName} 的一条连续对话。没有会话列表，长期的事情交给后台任务。`}
        actions={
          <span className="chip bg-paper-card text-ink-mute">
            <span
              className={cn(
                "size-1.5 rounded-full",
                realtime.status === "online" ? "bg-moss" : "bg-ink-faint",
              )}
            />
            {realtime.status === "online" ? "实时" : "重连中"}
          </span>
        }
      />

      <div className="space-y-7">
        {history.isPending && (
          <div className="flex justify-center py-16">
            <Spinner className="text-ink-faint" />
          </div>
        )}

        {!history.isPending && timeline.length === 0 && (
          <EmptyState
            icon={<LogoMark size={44} />}
            title={`${companionName} 已经在这里了`}
            description="这是你们唯一的对话框。说点什么，或者从时光回廊挑几条线索交给它。"
            action={
              <div className="flex max-w-lg flex-wrap justify-center gap-2">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="rounded-full border border-line bg-paper-card/70 px-3.5 py-2 text-left text-xs leading-5 text-ink-soft transition-colors hover:border-line-strong hover:bg-paper-card"
                    onClick={() => {
                      setText(suggestion);
                      inputRef.current?.focus();
                    }}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            }
          />
        )}

        {groups.map((group) => (
          <section key={group.key}>
            <div className="mb-4 flex items-center gap-3">
              <span className="text-[11px] tracking-[0.16em] text-ink-faint">{group.label}</span>
              <span className="h-px flex-1 bg-line/70" />
            </div>
            <div className="space-y-6">
              {group.items.map((item) =>
                item.kind === "user" ? (
                  <div key={`user:${item.id}`} className="flex justify-end">
                    <div className="max-w-[86%]">
                      <div className="rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-[14px] leading-6 whitespace-pre-wrap text-paper-card">
                        {item.message.content.startsWith("移交了") && (
                          <span className="mb-1 flex items-center gap-1 text-[11px] text-amber-soft">
                            <BookOpen size={11} /> 来自时光回廊
                          </span>
                        )}
                        {item.message.content}
                      </div>
                      <div className="mt-1 text-right text-[10px] text-ink-faint">
                        {formatTime(item.created_at)}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div key={`card:${item.id}`} className="flex gap-3">
                    <div className="mt-1 shrink-0">
                      <LogoMark size={30} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="mb-1.5 flex items-baseline gap-2">
                        <span className="font-display text-sm font-semibold text-ink">
                          {companionName}
                        </span>
                        <span className="text-[10px] text-ink-faint">
                          {formatTime(item.created_at)}
                        </span>
                      </div>
                      {item.card.render_type === "text_bubble" ? (
                        <div className="rounded-2xl rounded-tl-md border border-line/80 bg-paper-card/90 px-4 py-3 shadow-[var(--shadow-card)]">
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
            <div className="mt-1 shrink-0">
              <LogoMark size={30} />
            </div>
            <div className="rounded-2xl rounded-tl-md border border-line/80 bg-paper-card/80 px-4 py-2">
              <TypingDots />
            </div>
          </div>
        )}

        <div ref={endRef} />
      </div>

      <div className="sticky bottom-20 z-10 mt-8 md:bottom-4">
        {showJump && (
          <button
            type="button"
            onClick={() => {
              stickRef.current = true;
              endRef.current?.scrollIntoView({ behavior: "smooth" });
            }}
            className="absolute -top-11 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-line bg-paper-card px-3 py-1.5 text-[11px] text-ink-mute shadow-[var(--shadow-card)]"
          >
            <ArrowDown size={12} /> 回到最新
          </button>
        )}
        <div className="card p-2.5 shadow-[var(--shadow-float)]">
          <textarea
            ref={inputRef}
            value={text}
            rows={2}
            placeholder="和拾光说点什么…"
            className="max-h-40 min-h-14 w-full resize-none bg-transparent px-2 py-1.5 text-[14px] leading-6 text-ink placeholder:text-ink-faint focus:outline-none"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <div className="flex items-center justify-between gap-2 px-1 pt-1">
            <span className="hidden items-center gap-1 text-[10px] text-ink-faint sm:flex">
              <Sparkles size={11} />
              长任务会转到「任务」后台继续，不占这条对话
            </span>
            <div className="ml-auto flex items-center gap-2">
              <span className="hidden text-[10px] text-ink-faint md:inline">Ctrl / ⌘ + Enter</span>
              <button
                type="button"
                className="btn-primary size-9 rounded-full p-0"
                aria-label="发送"
                disabled={!text.trim() || send.isPending}
                onClick={submit}
              >
                {send.isPending ? <Spinner /> : <Send size={15} />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {history.data && history.data.messages.length > 0 && (
        <p className="mt-4 text-center text-[10px] text-ink-faint">
          已显示 {timeline.length} 条记录 · 更早的对话仍保存在服务端
        </p>
      )}
    </div>
  );
};
