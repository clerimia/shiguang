import {
  Calendar as BaseCalendar,
  CalendarDay as BaseCalendarDay,
  CalendarGrid as BaseCalendarGrid,
  CalendarHeading as BaseCalendarHeading,
  CalendarNext as BaseCalendarNext,
  CalendarPrevious as BaseCalendarPrevious,
  CalendarWeekday as BaseCalendarWeekday,
  CalendarWeekdays as BaseCalendarWeekdays,
  CalendarWeeks as BaseCalendarWeeks,
} from "@ui-sdk/react/calendar";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

type CalendarProps = React.ComponentProps<typeof BaseCalendar> & {
  markedDates?: ReadonlySet<string>;
};

function Calendar({
  className,
  locale = "zh-CN",
  showOutsideDays = true,
  markedDates,
  children,
  ...props
}: CalendarProps) {
  return (
    <BaseCalendar
      locale={locale}
      showOutsideDays={showOutsideDays}
      className={cn("w-full select-none", className)}
      {...props}
    >
      {children ?? (
        <>
          <div className="flex items-center justify-between gap-2 pb-2">
            <CalendarPrevious aria-label="上个月">
              <ChevronLeft size={15} aria-hidden="true" />
            </CalendarPrevious>
            <CalendarHeading />
            <CalendarNext aria-label="下个月">
              <ChevronRight size={15} aria-hidden="true" />
            </CalendarNext>
          </div>
          <CalendarGrid>
            <CalendarWeekdays>{(index) => <CalendarWeekday index={index} />}</CalendarWeekdays>
            <CalendarWeeks>
              {(cell) => (
                <CalendarDay value={cell.date} marked={markedDates?.has(cell.date) ?? false} />
              )}
            </CalendarWeeks>
          </CalendarGrid>
        </>
      )}
    </BaseCalendar>
  );
}

function CalendarHeading({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCalendarHeading>, "className"> & { className?: string }) {
  return (
    <BaseCalendarHeading
      className={cn("text-[13px] font-medium text-heading tabular-nums", className)}
      {...props}
    />
  );
}

function CalendarPrevious({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCalendarPrevious>, "className"> & { className?: string }) {
  return (
    <BaseCalendarPrevious
      className={cn(
        "flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35",
        className,
      )}
      {...props}
    />
  );
}

function CalendarNext({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCalendarNext>, "className"> & { className?: string }) {
  return (
    <BaseCalendarNext
      className={cn(
        "flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-heading focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35",
        className,
      )}
      {...props}
    />
  );
}

function CalendarGrid({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCalendarGrid>, "className"> & { className?: string }) {
  return (
    <BaseCalendarGrid
      className={cn("w-full table-fixed border-collapse", className)}
      {...props}
    />
  );
}

function CalendarWeekdays(props: React.ComponentProps<typeof BaseCalendarWeekdays>) {
  return <BaseCalendarWeekdays {...props} />;
}

function CalendarWeekday({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCalendarWeekday>, "className"> & { className?: string }) {
  return (
    <BaseCalendarWeekday
      className={cn("pb-1.5 text-center text-[11px] font-normal text-muted-foreground", className)}
      {...props}
    />
  );
}

function CalendarWeeks(props: React.ComponentProps<typeof BaseCalendarWeeks>) {
  return <BaseCalendarWeeks {...props} />;
}

function CalendarDay({
  className,
  marked = false,
  children,
  ...props
}: Omit<React.ComponentProps<typeof BaseCalendarDay>, "className"> & {
  className?: string;
  marked?: boolean;
}) {
  return (
    <BaseCalendarDay
      className={cn(
        "group cursor-pointer p-0.5 text-center align-middle outline-none data-[disabled]:cursor-default",
        className,
      )}
      {...props}
    >
      {children ??
        ((state) => (
          <span
            className={cn(
              "relative mx-auto flex size-8 items-center justify-center rounded-full text-[13px] font-normal tabular-nums transition-colors group-focus-visible:ring-2 group-focus-visible:ring-ring",
              state.selected
                ? "bg-brand text-brand-foreground group-hover:bg-brand/90"
                : state.today
                  ? "font-medium text-brand group-hover:bg-secondary"
                  : state.outside
                    ? "text-muted-foreground/45 group-hover:bg-secondary"
                    : "text-foreground group-hover:bg-secondary",
              state.disabled && "opacity-35",
            )}
          >
            {state.label}
            {marked && (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute bottom-1 size-[3px] rounded-full",
                  state.selected ? "bg-brand-foreground/85" : "bg-brand/70",
                )}
              />
            )}
          </span>
        ))}
    </BaseCalendarDay>
  );
}

export {
  Calendar,
  CalendarDay,
  CalendarGrid,
  CalendarHeading,
  CalendarNext,
  CalendarPrevious,
  CalendarWeekday,
  CalendarWeekdays,
  CalendarWeeks,
};
