import type { OutboxMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Send } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MessageView } from "../components/MessageView";
import { useToast } from "../components/toast";
import { LogoMark, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { formatTime } from "../lib/utils";

type Entry =
  | { kind: "user"; id: string; created_at: string; content: string }
  | { kind: "assistant"; id: string; created_at: string; message: OutboxMessage };

export const RoutineSetupPage = () => {
  const { id = "" } = useParams();
  const [text, setText] = useState("");
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();

  const detail = useQuery({
    queryKey: ["routine-setup", id],
    queryFn: () => api.routineSetup(id),
    enabled: Boolean(id),
    refetchInterval: 4_000,
  });

  const start = useMutation({
    mutationFn: () => api.startRoutineSetup(text.trim()),
    onSuccess: (result) => {
      setText("");
      void queryClient.invalidateQueries({ queryKey: ["routines"] });
      navigate(`/routines/setup/${result.session.id}`);
    },
    onError: (error) => toast(error instanceof Error ? error.message : "发送失败", "error"),
  });

  const reply = useMutation({
    mutationFn: () => api.replyRoutineSetup(id, text.trim()),
    onSuccess: async () => {
      setText("");
      await queryClient.invalidateQueries({ queryKey: ["routine-setup", id] });
      void queryClient.invalidateQueries({ queryKey: ["routines"] });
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

  return (
    <div>
      <Button variant="ghost" size="xs" asChild className="mb-4 -ml-2 text-muted-foreground">
        <Link to="/tasks">
          <ArrowLeft size={13} /> 事情
        </Link>
      </Button>

      <header className="mb-6">
        <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.02em] text-heading">
          安排周期任务
        </h1>
        <p className="mt-1 text-[13px] text-muted-foreground">
          说清楚你想什么时候被提醒，助手会复述一遍等你确认。
        </p>
      </header>

      <div className="space-y-6">
        {detail.isPending && (
          <div className="flex justify-center py-16">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}{" "}
        {entries.map((entry) =>
          entry.kind === "user" ? (
            <div key={`u:${entry.id}`} className="flex justify-end">
              <div className="max-w-[84%]">
                <div className="rounded-[20px] rounded-br-[6px] bg-white/80 px-4 py-3 text-[14px] leading-6 whitespace-pre-wrap text-foreground">
                  {entry.content}
                </div>
                <div className="mt-1 pr-1 text-right text-[11px] text-muted-foreground/45">
                  {formatTime(entry.created_at)}
                </div>
              </div>
            </div>
          ) : (
            <div key={`a:${entry.id}`} className="flex gap-3">
              <div className="mt-0.5 shrink-0">
                <LogoMark size={26} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="mb-1 text-[11px] text-muted-foreground/45">
                  {formatTime(entry.created_at)}
                </div>
                <MessageView message={entry.message} />
              </div>
            </div>
          ),
        )}
      </div>

      <div className="fixed inset-x-0 bottom-24 z-30 px-4 sm:px-6 md:bottom-5">
        <div className="relative mx-auto w-full max-w-[720px]">
          <div className="glass-panel-strong rounded-[26px] p-2 shadow-float">
            <Textarea
              value={text}
              rows={2}
              placeholder="每天早上八点提醒我看看今天的回廊"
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
                disabled={!text.trim() || reply.isPending}
                onClick={submit}
              >
                {reply.isPending ? <Spinner /> : <Send size={15} />}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
