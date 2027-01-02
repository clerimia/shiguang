import { settingsApi } from "@/features/settings/api";
import type { ModelConfig, SettingsUsage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

import { cn } from "@/lib/utils";
import { safeFailure } from "./safeFailure";
import { settingsKeys } from "./sections";
import { Card, LoadingRows, Retry, SectionTitle } from "./SettingsUi";

const periods = { today: "今日", last_7_days: "7 日", last_30_days: "30 日" };
type Period = keyof typeof periods;

function compact(n: number) {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + "k";
  return String(n);
}
const dateLabel = (date: string) => date.slice(5).replace("-", "/");

function UsageChart({ usage, period }: { usage: SettingsUsage; period: Period }) {
  const totals = usage[period];
  const days = usage.daily.slice(period === "last_7_days" ? -7 : -30);
  const peak = Math.max(1, ...days.map((d) => d.total_tokens));
  const limit = usage.daily_token_budget;
  const percent =
    limit === null ? 0 : limit === 0 ? 100 : Math.min(100, (100 * totals.total_tokens) / limit);
  return (
    <div className="px-4 pt-4 pb-4 text-xs text-muted-foreground tabular-nums">
      <div className="mb-3 grid grid-cols-3 gap-4">
        {(
          [
            ["总 Token", totals.total_tokens],
            ["输入", totals.input_tokens],
            ["输出", totals.output_tokens],
          ] as const
        ).map(([title, value]) => (
          <div key={title}>
            {title}
            <div
              title={String(value)}
              className={cn(
                "mt-1 truncate font-medium text-heading",
                title === "总 Token" ? "text-2xl" : "text-lg",
              )}
            >
              {compact(value)}
            </div>
            {title === "总 Token" && <span className="text-[11px]">{totals.calls} 次调用</span>}
          </div>
        ))}
      </div>
      {!totals.calls ? (
        <>
          <div className="mb-2 h-1 rounded-full bg-secondary" />
          暂无用量记录
        </>
      ) : period === "today" ? (
        <>
          <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
            <div
              style={{ width: percent + "%" }}
              className={cn(
                "h-full rounded-full",
                percent >= 100 ? "bg-destructive" : percent >= 80 ? "bg-warning" : "bg-brand",
              )}
            />
          </div>
          <div className="mt-2 flex flex-wrap justify-between gap-2">
            <span>已用 {totals.total_tokens}</span>
            <span>{limit === null ? "不限额" : "上限 " + limit}</span>
          </div>
        </>
      ) : (
        <>
          <div
            className={cn("flex h-16 items-end", period === "last_7_days" ? "gap-2" : "gap-[3px]")}
          >
            {days.map((day) => {
              const label =
                dateLabel(day.date) + " · " + day.total_tokens + " · " + day.calls + " 次";
              return (
                <Tooltip key={day.date}>
                  <TooltipTrigger
                    aria-label={label}
                    className="flex h-full min-w-0 flex-1 items-end rounded-sm outline-ring"
                  >
                    <span
                      className={cn(
                        "min-h-[3px] w-full rounded-t-[3px] transition-colors",
                        !day.total_tokens
                          ? "bg-secondary"
                          : day.total_tokens === peak || day === days.at(-1)
                            ? "bg-brand"
                            : "bg-brand-light/70 hover:bg-brand",
                      )}
                      style={{ height: (100 * day.total_tokens) / peak + "%" }}
                    />
                  </TooltipTrigger>
                  <TooltipContent>{label}</TooltipContent>
                </Tooltip>
              );
            })}
          </div>
          <div className="mt-1.5 flex justify-between text-[11px]">
            <span>{dateLabel(days[0]?.date ?? "")}</span>
            <span>{dateLabel(days.at(-1)?.date ?? "")}</span>
          </div>
        </>
      )}
    </div>
  );
}

export function UsageSettings({ config }: { config?: ModelConfig }) {
  const client = useQueryClient();
  const { toast } = useToast();
  const query = useQuery({ queryKey: settingsKeys.usage, queryFn: settingsApi.settingsUsage });
  const usage = query.data;
  const [period, setPeriod] = useState<Period>("today");
  const [draft, setDraft] = useState<string>();
  const current = String(config?.daily_token_budget ?? "");
  const value = draft ?? current;
  const budget = value === "" ? null : Number(value);
  const invalid = budget !== null && (!Number.isSafeInteger(budget) || budget < 0);
  const apply = useMutation({
    mutationFn: () => settingsApi.updateModelConfig({ daily_token_budget: budget }),
    onSuccess: async (updated) => {
      client.setQueryData(settingsKeys.model, updated);
      setDraft(undefined);
      await client.invalidateQueries({ queryKey: settingsKeys.usage });
      toast("已保存", "success");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  return (
    <div>
      <SectionTitle title="用量与预算">
        <SegmentedControl<Period>
          aria-label="用量范围"
          value={period}
          onValueChange={(next) => {
            if (next) setPeriod(next);
          }}
        >
          {Object.entries(periods).map(([key, label]) => (
            <SegmentedControlItem key={key} value={key}>
              {label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </SectionTitle>
      <Card>
        {!usage ? (
          query.isPending ? (
            <LoadingRows />
          ) : (
            <Retry onRetry={() => void query.refetch()} />
          )
        ) : (
          <>
            <UsageChart usage={usage} period={period} />
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[14px] text-heading">
              <span>每日 Token 上限</span>
              {!config ? (
                <span className="tabular-nums">{usage.daily_token_budget ?? "不限"}</span>
              ) : (
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    inputMode="numeric"
                    aria-label="每日 Token 上限"
                    min={0}
                    disabled={apply.isPending}
                    className="w-32 text-right tabular-nums"
                    placeholder="不限"
                    value={value}
                    aria-invalid={invalid}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                  {value !== current && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={apply.isPending || invalid}
                      onClick={() => apply.mutate()}
                    >
                      应用
                    </Button>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
