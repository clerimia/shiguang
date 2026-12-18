import type { OutboxMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronLeft, Clock } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Textarea } from "@/components/ui/textarea";
import { MessageView } from "../components/MessageView";
import { useToast } from "../components/toast";
import { Spinner } from "../components/ui";
import { api } from "../lib/api";
import { scopedKey, useCare } from "../lib/care";
import { cn, formatTime } from "../lib/utils";

type Entry =
  | { kind: "user"; id: string; created_at: string; content: string }
  | { kind: "assistant"; id: string; created_at: string; message: OutboxMessage };

const QUICK_SUGGESTIONS = [
  "每天早上 8:00 总结昨日回廊",
  "每周五 18:00 梳理本周任务",
  "工作日 9:00 提醒我列出今日重点",
];

export const RoutineSetupPage = () => {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const [text, setText] = useState(() => params.get("prompt") ?? "");
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { viewMemberId } = useCare();

  useEffect(() => {
    const prompt = params.get("prompt");
    if (prompt) {
      setText(prompt);
      const next = new URLSearchParams(params);
      next.delete("prompt");
      setParams(next, { replace: true });
    }
  }, [params, setParams]);

  const detail = useQuery({
    queryKey: scopedKey("routine-setup", viewMemberId, id),
    queryFn: () => api.routineSetup(id),
    enabled: Boolean(id),
    refetchInterval: 4_000,
  });

  const start = useMutation({
    mutationFn: () => api.startRoutineSetup(text.trim()),
    onSuccess: (result) => {
      setText("");
      void queryClient.invalidateQueries({ queryKey: scopedKey("routines", viewMemberId) });
      navigate(`/routines/setup/${result.session.id}`);
    },
    onError: (error) => toast(error instanceof Error ? error.message : "发送失败", "error"),
  });

  const reply = useMutation({
    mutationFn: () => api.replyRoutineSetup(id, text.trim()),
    onSuccess: async () => {
      setText("");
      await queryClient.invalidateQueries({
        queryKey: scopedKey("routine-setup", viewMemberId, id),
      });
      void queryClient.invalidateQueries({ queryKey: scopedKey("routines", viewMemberId) });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "发送失败", "error"),
  });

  const entries = useMemo<Entry[]>(() => {
    const data = detail.data;
    if (!data) return [];
    const items: Entry[] = [
      ...data.user_messages.map<Entry>((message) => ({
        kind: "user",
        id: message.id,
        created_at: message.created_at,
        content: message.content,
      })),
      ...data.messages.map<Entry>((record) => ({
        kind: "assistant",
        id: record.id,
        created_at: record.created_at,
        message: record,
      })),
    ];
    return items.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }, [detail.data]);

  const submit = () => {
    if (!text.trim()) return;
    if (id) {
      if (!reply.isPending) reply.mutate();
      return;
    }
    if (!start.isPending) start.mutate();
  };

  const pending = start.isPending || reply.isPending;
  const canSend = Boolean(text.trim()) && !pending;

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="scroll-pad-island min-h-0 flex-1 overflow-y-auto px-3 py-2 sm:px-4">
        <div className="single-col">
          <header className="mb-5 flex items-center gap-3">
            <Link
              to="/tasks?tab=routines"
              aria-label="返回"
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <ChevronLeft size={17} />
            </Link>
            <h1 className="text-[18px] leading-7 font-medium text-heading">创建定时任务</h1>
          </header>

          <div className="space-y-4 pb-4">
            {detail.isPending && (
              <div className="flex justify-center py-16">
                <Spinner className="text-muted-foreground/50" />
              </div>
            )}

            {!id && entries.length === 0 && (
              <div className="flex flex-col items-center justify-center py-16 text-center">
                <span className="flex size-12 items-center justify-center rounded-2xl bg-white/85 text-heading shadow-soft">
                  <Clock size={22} />
                </span>
                <p className="mt-4 text-[15px] font-medium text-heading">告诉我你想定时做什么</p>
              </div>
            )}

            {entries.map((entry) =>
              entry.kind === "user" ? (
                <div key={`u:${entry.id}`} className="flex justify-end">
                  <div className="max-w-[82%] min-w-0">
                    <div className="rounded-[20px] rounded-br-[6px] bg-bubble-user px-3.5 py-2.5 text-[14px] leading-5 whitespace-pre-wrap text-foreground">
                      {entry.content}
                    </div>
                    <div className="mt-1 pr-1 text-right text-[11px] text-muted-foreground">
                      {formatTime(entry.created_at)}
                    </div>
                  </div>
                </div>
              ) : (
                <div key={`a:${entry.id}`} className="flex justify-start">
                  <div className="max-w-[92%] min-w-0">
                    <div className="rounded-[18px] rounded-bl-[6px] bg-bubble-assistant px-4 py-3 shadow-soft">
                      <MessageView message={entry.message} />
                    </div>
                    <div className="mt-1 pl-1 text-[11px] text-muted-foreground">
                      {formatTime(entry.created_at)} · 内容由 AI 生成
                    </div>
                  </div>
                </div>
              ),
            )}
          </div>
        </div>
      </div>

      <div className="floating-composer-wrap px-3 sm:px-4">
        <div className="single-col">
          {!id && entries.length === 0 && (
            <div className="pointer-events-auto mb-2.5 flex flex-wrap gap-1.5">
              {QUICK_SUGGESTIONS.map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => setText(item)}
                  className="rounded-full border border-glass-border bg-white/75 px-3 py-1.5 text-xs text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
                >
                  {item}
                </button>
              ))}
            </div>
          )}

          <div className="floating-island pointer-events-auto flex items-end gap-2 rounded-[26px] p-1.5">
            <Textarea
              value={text}
              rows={1}
              autoResize
              submitShortcut="mod+enter"
              onSubmit={submit}
              placeholder="每天早上八点提醒我看看今天的回廊"
              className="max-h-32 min-h-9 flex-1 resize-none border-0 bg-transparent px-2.5 py-2 text-[14px] leading-5 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
              onChange={(event) => setText(event.target.value)}
            />
            <button
              type="button"
              aria-label="发送"
              disabled={!canSend}
              onClick={submit}
              className={cn(
                "flex size-9 shrink-0 items-center justify-center rounded-full transition-all",
                canSend
                  ? "bg-composer-send text-white hover:brightness-110"
                  : "bg-secondary text-muted-foreground/50",
              )}
            >
              {pending ? <Spinner /> : <ArrowUp size={17} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
