import {
  Resizable as BaseResizable,
  ResizableHandle as BaseResizableHandle,
  ResizablePanel as BaseResizablePanel,
} from "@ui-sdk/react/resizable";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Resizable({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseResizable>, "className"> & { className?: string }) {
  return <BaseResizable className={cn("flex h-full min-h-0 w-full", className)} {...props} />;
}

function ResizablePanel({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseResizablePanel>, "className"> & { className?: string }) {
  return (
    <BaseResizablePanel className={cn("min-h-0 min-w-0 overflow-hidden", className)} {...props} />
  );
}

function ResizableHandle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseResizableHandle>, "className"> & { className?: string }) {
  return (
    <BaseResizableHandle
      aria-label="调整左右栏宽度"
      className={cn(
        "group relative flex w-2.5 shrink-0 cursor-col-resize items-center justify-center outline-none select-none",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className="h-9 w-1 rounded-full bg-transparent transition-colors duration-150 group-hover:bg-foreground/20 group-focus-visible:bg-brand group-data-[dragging]:bg-brand group-data-[hovering]:bg-foreground/20"
      />
    </BaseResizableHandle>
  );
}

export { Resizable, ResizableHandle, ResizablePanel };
