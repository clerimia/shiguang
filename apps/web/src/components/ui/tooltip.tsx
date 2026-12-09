import {
  Tooltip as BaseTooltip,
  TooltipContent as BaseTooltipContent,
  TooltipTrigger as BaseTooltipTrigger,
} from "@ui-sdk/react/tooltip";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Tooltip(props: React.ComponentProps<typeof BaseTooltip>) {
  return <BaseTooltip {...props} />;
}

function TooltipTrigger(props: React.ComponentProps<typeof BaseTooltipTrigger>) {
  return <BaseTooltipTrigger {...props} />;
}

function TooltipContent({
  className,
  sideOffset = 6,
  ...props
}: Omit<React.ComponentProps<typeof BaseTooltipContent>, "className"> & { className?: string }) {
  return (
    <BaseTooltipContent
      sideOffset={sideOffset}
      className={cn(
        "z-60 w-fit rounded-lg bg-primary px-2.5 py-1 text-[11px] text-primary-foreground shadow-float animate-fade",
        className,
      )}
      {...props}
    />
  );
}

export { Tooltip, TooltipContent, TooltipTrigger };
