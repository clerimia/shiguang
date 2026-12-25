import {
  SegmentedControl as BaseSegmentedControl,
  SegmentedControlIndicator as BaseSegmentedControlIndicator,
  SegmentedControlItem as BaseSegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import * as React from "react";
import { cn } from "@/lib/utils";

type SegmentedControlVariant = "default" | "pill";

const SegmentedVariantContext = React.createContext<SegmentedControlVariant>("default");

function SegmentedControl<T extends string = string>({
  className,
  variant = "default",
  children,
  ...props
}: Omit<React.ComponentProps<typeof BaseSegmentedControl<T>>, "className" | "children"> & {
  className?: string;
  variant?: SegmentedControlVariant;
  children?: React.ReactNode;
}) {
  return (
    <SegmentedVariantContext.Provider value={variant}>
      <BaseSegmentedControl
        className={cn(
          "relative isolate inline-flex items-center gap-0.5",
          variant === "pill"
            ? "h-11 w-full rounded-full border border-glass-border bg-white/55 p-1 shadow-soft backdrop-blur-md"
            : "h-8 rounded-[9px] bg-segmented-track p-[3px]",
          className,
        )}
        {...props}
      >
        <BaseSegmentedControlIndicator
          className={cn(
            "pointer-events-none absolute top-[var(--segmented-control-indicator-top)] left-[var(--segmented-control-indicator-left)] h-[var(--segmented-control-indicator-height)] w-[var(--segmented-control-indicator-width)] bg-white shadow-soft transition-all duration-150 ease-standard",
            variant === "pill" ? "rounded-full" : "rounded-[7px]",
          )}
        />
        {children}
      </BaseSegmentedControl>
    </SegmentedVariantContext.Provider>
  );
}

function SegmentedControlItem({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseSegmentedControlItem>, "className"> & {
  className?: string;
}) {
  const variant = React.useContext(SegmentedVariantContext);
  return (
    <BaseSegmentedControlItem
      className={cn(
        "relative z-1 inline-flex flex-1 cursor-pointer items-center justify-center font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[checked]:text-heading data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45",
        variant === "pill"
          ? "h-9 rounded-full px-4 text-[14px]"
          : "h-[26px] rounded-[7px] px-3 text-[13px]",
        className,
      )}
      {...props}
    />
  );
}

export { SegmentedControl, SegmentedControlItem };
