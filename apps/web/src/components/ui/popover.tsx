import {
  Popover as BasePopover,
  PopoverClose as BasePopoverClose,
  PopoverContent as BasePopoverContent,
  PopoverDescription as BasePopoverDescription,
  PopoverTitle as BasePopoverTitle,
  PopoverTrigger as BasePopoverTrigger,
} from "@ui-sdk/react/popover";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Popover({ container, ...props }: React.ComponentProps<typeof BasePopover>) {
  const defaultContainer = typeof document !== "undefined" ? document.body : undefined;
  return <BasePopover container={container ?? defaultContainer} {...props} />;
}

function PopoverTrigger(props: React.ComponentProps<typeof BasePopoverTrigger>) {
  return <BasePopoverTrigger {...props} />;
}

function PopoverClose(props: React.ComponentProps<typeof BasePopoverClose>) {
  return <BasePopoverClose {...props} />;
}

function PopoverContent({
  className,
  sideOffset = 6,
  ...props
}: Omit<React.ComponentProps<typeof BasePopoverContent>, "className"> & { className?: string }) {
  return (
    <BasePopoverContent
      sideOffset={sideOffset}
      className={cn(
        "pointer-events-auto z-30 flex max-w-80 animate-fade flex-col gap-2 rounded-xl border border-glass-border bg-popover p-3 text-sm text-foreground shadow-float backdrop-blur-md outline-none",
        className,
      )}
      {...props}
    />
  );
}

function PopoverTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BasePopoverTitle>, "className"> & { className?: string }) {
  return (
    <BasePopoverTitle className={cn("text-sm font-medium text-heading", className)} {...props} />
  );
}

function PopoverDescription({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BasePopoverDescription>, "className"> & {
  className?: string;
}) {
  return (
    <BasePopoverDescription className={cn("text-xs text-muted-foreground", className)} {...props} />
  );
}

export { Popover, PopoverClose, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger };
