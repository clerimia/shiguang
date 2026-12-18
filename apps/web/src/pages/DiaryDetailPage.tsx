import { useShortcut } from "@ui-sdk/react/shortcuts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, PenLine, RefreshCw, Save, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Markdown } from "../components/Markdown";
import { useToast } from "../components/toast";
import { Spinner } from "../components/ui";
import { api } from "../lib/api";
import { scopedKey, useCare } from "../lib/care";
import { cn, formatDate } from "../lib/utils";

export const DiaryDetailPage = () => {
  const { date = "" } = useParams();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { viewMemberId, isCareView } = useCare();

  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");

  const query = useQuery({
    queryKey: scopedKey("diary", viewMemberId, date),
    queryFn: () => api.diary(date),
    enabled: Boolean(date),
  });
  const diary = query.data;

  useEffect(() => {
    setEditing(false);
  }, [date, viewMemberId]);

  useEffect(() => {
    if (diary && !editing) {
      setTitle(diary.title);
      setContent(diary.content_md);
    }
  }, [diary, editing]);

  const save = useMutation({
    mutationFn: () =>
      api.updateDiary(date, {
        ...(title.trim() ? { title: title.trim() } : {}),
        content_md: content,
      }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(scopedKey("diary", viewMemberId, date), updated);
      setEditing(false);
      await queryClient.invalidateQueries({ queryKey: scopedKey("diaries", viewMemberId) });
      toast("日记已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const regenerate = useMutation({
    mutationFn: () => api.generateDiary(date),
    onSuccess: async (res) => {
      queryClient.setQueryData(scopedKey("diary", viewMemberId, date), res.diary);
      await queryClient.invalidateQueries({ queryKey: scopedKey("diaries", viewMemberId) });
      toast("日记已更新", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "生成失败", "error"),
  });

  const dirty = Boolean(diary && (title.trim() !== diary.title || content !== diary.content_md));

  useShortcut(
    "mod+s",
    () => {
      save.mutate();
    },
    {
      when: () => !isCareView && editing && dirty && !save.isPending,
      allowInInput: true,
      description: "保存日记",
    },
  );

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col">
        <header className="mb-4 flex items-center justify-between gap-3">
          <Link
            to="/tasks?tab=diary"
            aria-label="返回"
            className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
          >
            <ChevronLeft size={17} />
          </Link>

          {diary && !isCareView && (
            <div className="flex items-center gap-2">
              {editing ? (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setEditing(false);
                      setTitle(diary.title);
                      setContent(diary.content_md);
                    }}
                  >
                    <X size={13} /> 取消
                  </Button>
                  <Button
                    variant="brand"
                    size="sm"
                    disabled={!dirty || save.isPending}
                    onClick={() => save.mutate()}
                  >
                    {save.isPending ? <Spinner /> : <Save size={13} />} 保存
                  </Button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    aria-label="重新生成"
                    disabled={regenerate.isPending}
                    onClick={() => regenerate.mutate()}
                    className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white disabled:opacity-45"
                  >
                    <RefreshCw size={15} className={cn(regenerate.isPending && "animate-spin")} />
                  </button>
                  <button
                    type="button"
                    aria-label="编辑日记"
                    onClick={() => setEditing(true)}
                    className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
                  >
                    <PenLine size={15} />
                  </button>
                </>
              )}
            </div>
          )}
        </header>

        {query.isPending && (
          <div className="flex justify-center py-20">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}

        {query.isError && (
          <div className="py-20 text-center">
            <h1 className="text-lg font-medium text-heading">这篇日记还不存在</h1>
            <Link
              to="/tasks?tab=diary"
              className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "mt-5")}
            >
              返回日记列表
            </Link>
          </div>
        )}

        {diary && (
          <article className="rounded-[24px] bg-white/85 p-5 shadow-lg">
            <div className="text-[12px] text-muted-foreground">
              {formatDate(`${diary.date}T12:00:00`)}
            </div>
            {editing ? (
              <Input
                value={title}
                maxLength={120}
                onChange={(event) => setTitle(event.target.value)}
                className="mt-2 bg-muted text-[17px] font-medium"
              />
            ) : (
              <h1 className="mt-1 text-[20px] leading-7 font-medium text-heading">{diary.title}</h1>
            )}

            <div className="my-4 border-t border-border" />

            {editing ? (
              <Textarea
                value={content}
                rows={12}
                onChange={(event) => setContent(event.target.value)}
                className="min-h-[36vh] resize-y rounded-2xl bg-muted px-4 py-3 leading-6 focus-visible:bg-white"
              />
            ) : (
              <Markdown content={diary.content_md} />
            )}
          </article>
        )}
      </div>
    </div>
  );
};
