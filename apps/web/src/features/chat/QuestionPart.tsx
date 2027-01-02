import { tasksApi } from "@/features/tasks";
import type { MessagePart } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, CircleHelp } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { queryKeys } from "@/lib/query-keys";
import { cn } from "@/lib/utils";

export const QuestionPart = ({ part }: { part: Extract<MessagePart, { type: "question" }> }) => {
  const [replyText, setReplyText] = useState("");
  const [answered, setAnswered] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const taskId = part.task_id ?? null;

  const replyMutation = useMutation({
    mutationFn: (text: string) =>
      tasksApi.replyTask(taskId!, {
        text,
        strategy: "steer",
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (_result, text) => {
      setAnswered(text);
      setReplyText("");
      toast("已回复任务", "success");
      void queryClient.invalidateQueries({ queryKey: queryKeys.task(taskId!) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "发送失败", "error"),
  });

  const submitReply = (value: string) => {
    const trimmed = value.trim();
    if (!taskId || !trimmed || replyMutation.isPending) return;
    replyMutation.mutate(trimmed);
  };

  return (
    <div className="py-0.5">
      <div className="flex items-start gap-2">
        <CircleHelp size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
        <p className="text-[14px] leading-5 text-foreground">{part.text}</p>
      </div>
      {part.options && part.options.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5 pl-6">
          {part.options.map((option) =>
            taskId ? (
              <button
                key={option}
                type="button"
                disabled={replyMutation.isPending || answered !== null}
                onClick={() => submitReply(option)}
                className={cn(
                  "inline-flex h-[30px] items-center rounded-full border border-border-strong px-3 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60",
                  answered === option
                    ? "border-primary bg-primary text-primary-foreground"
                    : "bg-secondary text-foreground hover:bg-brand-soft hover:text-info",
                )}
              >
                {option}
              </button>
            ) : (
              <span
                key={option}
                className="inline-flex h-[30px] items-center rounded-full border border-border-strong px-3 text-xs text-muted-foreground"
              >
                {option}
              </span>
            ),
          )}
        </div>
      )}
      {taskId && answered === null && (
        <form
          className="mt-2.5 flex items-center gap-1.5 pl-6"
          onSubmit={(event) => {
            event.preventDefault();
            submitReply(replyText);
          }}
        >
          <Input
            value={replyText}
            disabled={replyMutation.isPending}
            placeholder="回复该任务"
            className="h-8 bg-muted text-[13px]"
            onChange={(event) => setReplyText(event.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            size="icon-sm"
            aria-label="回复任务"
            disabled={!replyText.trim() || replyMutation.isPending}
          >
            {replyMutation.isPending ? <Spinner className="size-3.5" /> : <ArrowUp size={14} />}
          </Button>
        </form>
      )}
      {taskId && answered !== null && (
        <div className="mt-2 flex items-center gap-1.5 pl-6 text-[11px] text-success">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
          <span>已回复</span>
        </div>
      )}
    </div>
  );
};
