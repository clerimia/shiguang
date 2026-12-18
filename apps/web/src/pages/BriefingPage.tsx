import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, Plus, RefreshCw, SlidersHorizontal, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { EmptyState, Field, Modal, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { scopedKey, useCare } from "../lib/care";
import { emitChatDraft } from "../lib/handoff";
import { useShellActions } from "../lib/shell-actions";
import { cn, dayKey } from "../lib/utils";

const formatBriefingDatePill = (dateStr: string): string => {
  const today = dayKey(new Date().toISOString());
  if (dateStr === today) return "今天";
  const parts = dateStr.split("-");
  return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : dateStr;
};

export const BriefingPage = () => {
  const bootstrap = useBootstrap();
  const { viewMemberId, viewScope, isCareView } = useCare();
  const shell = useShellActions();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [prefOpen, setPrefOpen] = useState(false);
  const [briefingTime, setBriefingTime] = useState(
    bootstrap.data?.companion.briefing_time ?? "07:30",
  );
  const [prefDraft, setPrefDraft] = useState("");

  useEffect(() => {
    setSelectedDate(null);
  }, [viewMemberId]);

  const query = useQuery({
    queryKey: scopedKey("briefings", viewMemberId),
    queryFn: api.briefings,
  });

  const data = query.data;
  const items = data?.items ?? [];
  const activeBriefing = items.find((item) => item.date === selectedDate) ?? items[0] ?? null;

  useEffect(() => {
    if (!prefOpen && data) {
      setPrefDraft(data.preference);
      setBriefingTime(data.briefing_time);
    }
  }, [data, prefOpen]);

  const generate = useMutation({
    mutationFn: () => api.generateBriefing(),
    onSuccess: async (res) => {
      setSelectedDate(res.briefing.date);
      await queryClient.invalidateQueries({ queryKey: scopedKey("briefings", viewMemberId) });
      toast("今日简报已更新", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "生成失败", "error"),
  });

  const savePreference = useMutation({
    mutationFn: async () => {
      await api.updateCompanion({ briefing_time: briefingTime });
      await api.updateBriefingPreference(prefDraft.trim());
    },
    onSuccess: async () => {
      setPrefOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: scopedKey("briefings", viewMemberId) }),
        queryClient.invalidateQueries({ queryKey: ["bootstrap", viewScope] }),
      ]);
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const companionName = bootstrap.data?.companion.name.trim() || "拾光";

  const askCompanion = (prompt: string) => {
    emitChatDraft(prompt);
    if (!shell?.isDesktop) {
      navigate("/chat?draft=1");
    }
  };

  return (
    <div className="scroll-pad-nav h-full min-h-0 overflow-y-auto px-3 pt-2 sm:px-4">
      <div className="single-col space-y-4">
        <header className="relative flex flex-col items-center pt-1 pb-1 text-center">
          <div className="text-[12px] text-muted-foreground tabular-nums">
            {data?.briefing_time ?? bootstrap.data?.companion.briefing_time ?? "07:30"}
          </div>
          <h1 className="mt-0.5 text-[18px] leading-6 font-medium text-heading">早间简报</h1>

          <div className="absolute top-1 right-0 flex items-center gap-2">
            <button
              type="button"
              aria-label="生成今日简报"
              disabled={generate.isPending}
              onClick={() => generate.mutate()}
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white disabled:opacity-45"
            >
              <RefreshCw size={15} className={cn(generate.isPending && "animate-spin")} />
            </button>
            <button
              type="button"
              aria-label="内容偏好设置"
              onClick={() => setPrefOpen(true)}
              className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white/80 text-foreground shadow-soft backdrop-blur-md transition-colors hover:bg-white"
            >
              <SlidersHorizontal size={15} />
            </button>
          </div>
        </header>

        <button
          type="button"
          onClick={() => setPrefOpen(true)}
          className="flex w-full items-center gap-2 rounded-full border border-glass-border bg-white/75 px-4 py-2.5 text-left text-[13px] shadow-soft backdrop-blur-md transition-colors hover:bg-white"
        >
          <SlidersHorizontal size={14} className="shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium text-heading">内容偏好设置：</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {data?.preference || "设置你的简报关注重点"}
          </span>
        </button>

        {items.length > 1 && (
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
            {items.map((item) => {
              const active = activeBriefing?.date === item.date;
              return (
                <button
                  key={item.date}
                  type="button"
                  onClick={() => setSelectedDate(item.date)}
                  className={cn(
                    "shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                    active
                      ? "bg-white text-heading shadow-soft"
                      : "bg-white/45 text-muted-foreground hover:bg-white/75 hover:text-foreground",
                  )}
                >
                  {formatBriefingDatePill(item.date)}
                </button>
              );
            })}
          </div>
        )}

        {query.isPending && (
          <div className="flex justify-center py-16">
            <Spinner className="text-muted-foreground/50" />
          </div>
        )}

        {!query.isPending && !activeBriefing && (
          <EmptyState
            icon={<Sun size={28} />}
            title="还没有今日简报"
            action={
              <Button
                variant="brand"
                className="rounded-full px-5"
                disabled={generate.isPending}
                onClick={() => generate.mutate()}
              >
                {generate.isPending ? <Spinner /> : <Plus size={15} />} 生成今日简报
              </Button>
            }
          />
        )}

        {activeBriefing && (
          <div className="space-y-4">
            {activeBriefing.sections.map((section, idx) => (
              <article
                key={`${activeBriefing.date}-${section.tag}-${idx}`}
                className="rounded-[24px] bg-white/90 p-5 shadow-lg"
              >
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-brand">
                  <CalendarDays size={13} className="shrink-0" />
                  <span>{section.tag}</span>
                </div>

                <h2 className="mt-1.5 text-[18px] leading-7 font-medium text-heading">
                  {section.title}
                </h2>

                {section.summary && (
                  <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                    {section.summary}
                  </p>
                )}

                {section.items.length > 0 && (
                  <ul className="mt-4 space-y-3">
                    {section.items.map((item, itemIdx) => (
                      <li key={`${item.title}-${itemIdx}`} className="flex items-start gap-2.5">
                        <span className="mt-2 size-2 shrink-0 rounded-full bg-brand-cta" />
                        <div className="min-w-0 flex-1">
                          <div className="text-[14px] leading-5 font-medium text-heading">
                            {item.title}
                          </div>
                          {item.detail && (
                            <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">
                              {item.detail}
                            </p>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {!isCareView && (
                  <div className="mt-4">
                    <button
                      type="button"
                      onClick={() =>
                        askCompanion(
                          section.suggested_prompt ||
                            `关于「${section.title}」，帮我看看接下来怎么推进。`,
                        )
                      }
                      className="inline-flex h-9 items-center rounded-full bg-brand-cta px-5 text-[13px] font-medium text-white shadow-soft transition-all hover:brightness-105"
                    >
                      问问 {companionName}
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>

      <Modal
        open={prefOpen}
        onClose={() => setPrefOpen(false)}
        title="简报偏好设置"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPrefOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={savePreference.isPending}
              onClick={() => savePreference.mutate()}
            >
              {savePreference.isPending ? <Spinner /> : null} 保存
            </Button>
          </>
        }
      >
        <Field label="每日推送时间">
          <Input
            type="time"
            value={briefingTime}
            onChange={(event) => setBriefingTime(event.target.value)}
          />
        </Field>
        <Field label="内容偏好">
          <Textarea
            rows={4}
            value={prefDraft}
            placeholder="例如：只保留最重要的两三件事，不要堆长清单。"
            className="min-h-28 resize-y"
            onChange={(event) => setPrefDraft(event.target.value)}
          />
        </Field>
      </Modal>
    </div>
  );
};
