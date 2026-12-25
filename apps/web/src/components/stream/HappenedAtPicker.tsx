import { CalendarDays, Clock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { dayHeaderWithDate, toLocalDateInput, toLocalTimeInput } from "@/lib/stream-helpers";
import { cn, dayKey } from "@/lib/utils";

const HOURS = Array.from({ length: 24 }, (_, idx) => String(idx).padStart(2, "0"));
const MINUTES = Array.from({ length: 60 }, (_, idx) => String(idx).padStart(2, "0"));

function formatYesterdayDateInput(): string {
  return dayKey(new Date(Date.now() - 86_400_000).toISOString());
}

function TimeScrollColumns({
  hour,
  minute,
  onSelectHour,
  onSelectMinute,
  onNow,
}: {
  hour: string;
  minute: string;
  onSelectHour: (value: string) => void;
  onSelectMinute: (value: string) => void;
  onNow: () => void;
}) {
  const hourListRef = useRef<HTMLDivElement>(null);
  const minuteListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const activeHour = hourListRef.current?.querySelector<HTMLButtonElement>('[data-selected="true"]');
    activeHour?.scrollIntoView({ block: "center" });
    const activeMinute = minuteListRef.current?.querySelector<HTMLButtonElement>(
      '[data-selected="true"]',
    );
    activeMinute?.scrollIntoView({ block: "center" });
  }, []);

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <div className="px-2 text-[11px] font-medium text-muted-foreground">时</div>
          <div
            ref={hourListRef}
            role="listbox"
            aria-label="选择小时"
            className="no-scrollbar max-h-48 space-y-0.5 overflow-y-auto pr-0.5"
          >
            {HOURS.map((item) => {
              const selected = item === hour;
              return (
                <button
                  key={item}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-selected={selected ? "true" : undefined}
                  onClick={() => onSelectHour(item)}
                  className={cn(
                    "flex h-7 w-full items-center justify-center rounded-full text-xs tabular-nums transition-colors",
                    selected
                      ? "bg-primary font-medium text-primary-foreground"
                      : "text-heading hover:bg-secondary",
                  )}
                >
                  {item}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1">
          <div className="px-2 text-[11px] font-medium text-muted-foreground">分</div>
          <div
            ref={minuteListRef}
            role="listbox"
            aria-label="选择分钟"
            className="no-scrollbar max-h-48 space-y-0.5 overflow-y-auto pr-0.5"
          >
            {MINUTES.map((item) => {
              const selected = item === minute;
              return (
                <button
                  key={item}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-selected={selected ? "true" : undefined}
                  onClick={() => onSelectMinute(item)}
                  className={cn(
                    "flex h-7 w-full items-center justify-center rounded-full text-xs tabular-nums transition-colors",
                    selected
                      ? "bg-primary font-medium text-primary-foreground"
                      : "text-heading hover:bg-secondary",
                  )}
                >
                  {item}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end border-t border-border pt-2">
        <Button type="button" variant="ghost" size="xs" onClick={onNow}>
          此刻
        </Button>
      </div>
    </div>
  );
}

export function HappenedAtPicker({
  dateStr,
  timeStr,
  onDateChange,
  onTimeChange,
  dateAriaLabel = "记录日期",
  timeAriaLabel = "记录时间",
  variant = "pill",
}: {
  dateStr: string;
  timeStr: string;
  onDateChange: (nextDate: string) => void;
  onTimeChange: (nextTime: string) => void;
  dateAriaLabel?: string;
  timeAriaLabel?: string;
  variant?: "pill" | "card";
}) {
  const [dateOpen, setDateOpen] = useState(false);
  const [timeOpen, setTimeOpen] = useState(false);

  const [rawHour = "00", rawMinute = "00"] = timeStr.split(":");
  const hour = rawHour.padStart(2, "0");
  const minute = rawMinute.padStart(2, "0");
  const displayDate = dateStr ? dayHeaderWithDate(dateStr) : "选择日期";
  const displayTime = `${hour}:${minute}`;
  const isCard = variant === "card";

  const triggerClass = (open: boolean) =>
    cn(
      "inline-flex shrink-0 items-center text-heading tabular-nums transition-colors hover:bg-white/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      isCard
        ? "h-11 w-full justify-start gap-2.5 rounded-2xl bg-white px-3.5 text-[13px] shadow-soft"
        : "h-8 gap-1.5 rounded-full bg-white px-3 text-xs",
      open && "ring-2 ring-ring/40",
    );

  return (
    <>
      <Popover open={dateOpen} onOpenChange={setDateOpen}>
        <PopoverTrigger
          render={
            <button type="button" aria-label={dateAriaLabel} className={triggerClass(dateOpen)}>
              <CalendarDays
                size={isCard ? 15 : 13}
                className="shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="truncate">{displayDate}</span>
            </button>
          }
        />
        <PopoverContent align="start" sideOffset={6} className="z-50 w-[268px] p-3">
          <Calendar
            mode="single"
            value={dateStr || null}
            onValueChange={(next) => {
              if (typeof next === "string" && next) {
                onDateChange(next);
                setDateOpen(false);
              }
            }}
          />
          <div className="mt-1 flex items-center justify-between border-t border-border pt-2">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                onDateChange(toLocalDateInput(new Date().toISOString()));
                setDateOpen(false);
              }}
            >
              今天
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                onDateChange(formatYesterdayDateInput());
                setDateOpen(false);
              }}
            >
              昨天
            </Button>
          </div>
        </PopoverContent>
      </Popover>

      <Popover open={timeOpen} onOpenChange={setTimeOpen}>
        <PopoverTrigger
          render={
            <button type="button" aria-label={timeAriaLabel} className={triggerClass(timeOpen)}>
              <Clock
                size={isCard ? 15 : 13}
                className="shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="truncate">{displayTime}</span>
            </button>
          }
        />
        <PopoverContent align="start" sideOffset={6} className="z-50 w-[224px] p-3">
          <TimeScrollColumns
            hour={hour}
            minute={minute}
            onSelectHour={(nextHour) => onTimeChange(`${nextHour}:${minute}`)}
            onSelectMinute={(nextMinute) => onTimeChange(`${hour}:${nextMinute}`)}
            onNow={() => {
              const nowIso = new Date().toISOString();
              onDateChange(toLocalDateInput(nowIso));
              onTimeChange(toLocalTimeInput(nowIso));
              setTimeOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </>
  );
}
