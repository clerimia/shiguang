import {
  Collapsible as BaseCollapsible,
  CollapsiblePanel as BaseCollapsiblePanel,
  CollapsibleTrigger as BaseCollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Collapsible({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCollapsible>, "className"> & { className?: string }) {
  return <BaseCollapsible className={cn("min-w-0", className)} {...props} />;
}

function CollapsibleTrigger({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCollapsibleTrigger>, "className"> & {
  className?: string;
}) {
  return (
    <BaseCollapsibleTrigger
      className={cn(
        "group inline-flex cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      {...props}
    />
  );
}

function CollapsiblePanel({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseCollapsiblePanel>, "className"> & {
  className?: string;
}) {
  return <BaseCollapsiblePanel className={cn("min-w-0 animate-fade", className)} {...props} />;
}

export { Collapsible, CollapsiblePanel, CollapsibleTrigger };
