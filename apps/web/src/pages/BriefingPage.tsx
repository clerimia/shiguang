import type { BriefingPeriod, ModelUnavailableReason } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, Moon, SlidersHorizontal, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { EmptyState, Field, Modal, Spinner } from "../components/ui";
import { ApiRequestError, api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { emitChatDraft } from "../lib/handoff";
import { useShellActions } from "../lib/shell-actions";
import { cn, dayKey } from "../lib/utils";
import { MODEL_REASON_META } from "./welcome/model-status";
import { settingsKeys } from "./settings/sections";
import { Status } from "./settings/SettingsUi";

const parsePeriod = (value: string | null): BriefingPeriod | null =>
  value === "morning" || value === "evening" ? value : null;

const parseDateParam = (value: string | null): string | null =>
  value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;

const defaultBriefingPeriod = (): BriefingPeriod =>
  new Date().getHours() >= 18 ? "evening" : "morning";

const formatBriefingDatePill = (dateStr: string): string => {
  const today = dayKey(new Date().toISOString());
  if (dateStr === today) return "今天";
  const parts = dateStr.split("-");
  return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : dateStr;
};

export const BriefingPage = () => {
  const bootstrap = useBootstrap();
  const shell = useShellActions();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const urlPeriod = parsePeriod(searchParams.get("period"));
  const urlDate = parseDateParam(searchParams.get("date"));
  const [period, setPeriod] = useState<BriefingPeriod>(() => urlPeriod ?? defaultBriefingPeriod());
  const [selectedDate, setSelectedDate] = useState<string | null>(() => urlDate);
  const [prefOpen, setPrefOpen] = useState(false);

  const isEvening = period === "evening";

  useEffect(() => {
    if (urlPeriod && urlPeriod !== period) {
      setPeriod(urlPeriod);
    }
  }, [urlPeriod, period]);

  useEffect(() => {
    if (urlDate !== null && urlDate !== selectedDate) {
      setSelectedDate(urlDate);
    }
  }, [urlDate, selectedDate]);

  const query = useQuery({
    queryKey: ["briefings"],
    queryFn: api.briefings,
  });

  const modelQuery = useQuery({
    queryKey: settingsKeys.model,
    queryFn: api.modelConfig,
    retry: false,
  });

  const data = query.data;
  const activeTime = isEvening
    ? (data?.evening_briefing_time ?? bootstrap.data?.bot.evening_briefing_time ?? "21:00")
    : (data?.briefing_time ?? bootstrap.data?.bot.briefing_time ?? "07:30");
  const activePreference = isEvening ? (data?.evening_preference ?? "") : (data?.preference ?? "");

  const [briefingTime, setBriefingTime] = useState(activeTime);
  const [prefDraft, setPrefDraft] = useState(activePreference);

  useEffect(() => {
    if (!prefOpen) {
      setPrefDraft(activePreference);
      setBriefingTime(activeTime);
    }
  }, [activePreference, activeTime, prefOpen]);

  const periodItems = (data?.items ?? []).filter((item) => (item.period ?? "morning") === period);
  const activeBriefing =
    periodItems.find((item) => item.date === selectedDate) ?? periodItems[0] ?? null;

  const handlePeriodChange = (next: BriefingPeriod) => {
    if (next === period) return;
    setPeriod(next);
    setSelectedDate(null);
    const updated = new URLSearchParams(searchParams);
    updated.set("period", next);
    updated.delete("date");
    setSearchParams(updated, { replace: true });
  };

  const handleDateChange = (date: string) => {
    setSelectedDate(date);
    const updated = new URLSearchParams(searchParams);
    updated.set("period", period);
    updated.set("date", date);
    setSearchParams(updated, { replace: true });
  };

  const savePreference = useMutation({
    mutationFn: async () => {
      await api.updateGeneralSettings(
        isEvening ? { evening_briefing_time: briefingTime } : { briefing_time: briefingTime },
      );
      await api.updateBriefingPreference(prefDraft.trim(), period);
    },
    onSuccess: async () => {
      setPrefOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["briefings"] }),
        queryClient.invalidateQueries({ queryKey: ["bootstrap"] }),
      ]);
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const companionName = bootstrap.data?.bot.name.trim() || "拾光";
  const periodTitle = isEvening ? "晚间简报" : "早间简报";

  const modelUnavailableError =
    query.error instanceof ApiRequestError &&
    query.error.status === 503 &&
    query.error.code === "MODEL_UNAVAILABLE"
      ? query.error
      : null;

  const modelUnavailableReason = (modelUnavailableError?.reason ??
    (modelQuery.data && modelQuery.data.availability !== "ready"
      ? modelQuery.data.reason
      : undefined)) as ModelUnavailableReason | undefined;

  const showModelRecovery =
    Boolean(modelUnavailableError) ||
    Boolean(
      !query.isPending &&
      !activeBriefing &&
      modelQuery.data &&
      modelQuery.data.availability !== "ready",
    );

  const recoveryLabel = modelUnavailableReason
    ? MODEL_REASON_META[modelUnavailableReason].label
    : "模型暂不可用";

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
          <div className="text-[12px] text-muted-foreground tabular-nums">{activeTime}</div>
          <h1 className="mt-0.5 text-[18px] leading-6 font-medium text-heading">{periodTitle}</h1>

          <div className="absolute top-1 right-0 flex items-center gap-2">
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

        <div className="mx-auto max-w-[200px]">
          <SegmentedControl
            variant="pill"
            aria-label="简报时段"
            value={period}
            onValueChange={(value) => {
              if (value === "morning" || value === "evening") handlePeriodChange(value);
            }}
          >
            <SegmentedControlItem value="morning">早间</SegmentedControlItem>
            <SegmentedControlItem value="evening">晚间</SegmentedControlItem>
          </SegmentedControl>
        </div>

        <button
          type="button"
          onClick={() => setPrefOpen(true)}
          className="flex w-full items-center gap-2 rounded-full border border-glass-border bg-white/75 px-4 py-2.5 text-left text-[13px] shadow-soft backdrop-blur-md transition-colors hover:bg-white"
        >
          <SlidersHorizontal size={14} className="shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium text-heading">内容偏好设置：</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {activePreference || (isEvening ? "设置晚间复盘关注重点" : "设置早间简报关注重点")}
          </span>
        </button>

        {periodItems.length > 1 && (
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
            {periodItems.map((item) => {
              const active = activeBriefing?.date === item.date;
              return (
                <button
                  key={`${item.date}-${item.period}`}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleDateChange(item.date)}
                  className={cn(
                    "shrink-0 rounded-full px-3 py-1 text-xs font-medium tabular-nums transition-colors",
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
            icon={isEvening ? <Moon size={28} /> : <Sun size={28} />}
            title={isEvening ? "还没有晚间简报" : "还没有早间简报"}
            action={
              showModelRecovery ? (
                <div className="flex flex-col items-center gap-3">
                  <Status tone="warning">{recoveryLabel}</Status>
                  <Link
                    to="/settings?section=model"
                    className="inline-flex h-9 items-center rounded-full bg-white px-4 text-[13px] font-medium text-heading shadow-soft hover:bg-modal-surface"
                  >
                    前往模型设置
                  </Link>
                </div>
              ) : undefined
            }
          />
        )}

        {activeBriefing && (
          <div className="space-y-4">
            {activeBriefing.sections.map((section, idx) => (
              <article
                key={`${activeBriefing.date}-${activeBriefing.period}-${section.tag}-${idx}`}
                className="rounded-[24px] bg-white/90 p-5 shadow-lg"
              >
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-brand">
                  {isEvening ? (
                    <Moon size={13} className="shrink-0" />
                  ) : (
                    <CalendarDays size={13} className="shrink-0" />
                  )}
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
              </article>
            ))}
          </div>
        )}
      </div>

      <Modal
        open={prefOpen}
        onClose={() => setPrefOpen(false)}
        title={isEvening ? "晚间简报设置" : "早间简报设置"}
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
        <Field label={isEvening ? "晚间推送时间" : "早间推送时间"}>
          <Input
            type="time"
            aria-label={isEvening ? "晚间推送时间" : "早间推送时间"}
            value={briefingTime}
            onChange={(event) => setBriefingTime(event.target.value)}
          />
        </Field>
        <Field label="内容偏好">
          <Textarea
            rows={4}
            aria-label="内容偏好"
            value={prefDraft}
            placeholder={
              isEvening
                ? "例如：重点回顾今天的拾光记录与完成事项，控制在一两段内。"
                : "例如：只保留最重要的两三件事，不要堆长清单。"
            }
            className="min-h-28 resize-y"
            onChange={(event) => setPrefDraft(event.target.value)}
          />
        </Field>
      </Modal>
    </div>
  );
};
