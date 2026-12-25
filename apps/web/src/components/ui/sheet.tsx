import {
  Drawer as BaseDrawer,
  DrawerBackdrop as BaseDrawerBackdrop,
  DrawerClose as BaseDrawerClose,
  DrawerContent as BaseDrawerContent,
  DrawerDescription as BaseDrawerDescription,
  DrawerHandle as BaseDrawerHandle,
  DrawerTitle as BaseDrawerTitle,
  DrawerTrigger as BaseDrawerTrigger,
} from "@ui-sdk/react/drawer";
import { X } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Drawer({
  side = "right",
  container,
  ...props
}: React.ComponentProps<typeof BaseDrawer>) {
  const defaultContainer = typeof document !== "undefined" ? document.body : undefined;
  return <BaseDrawer side={side} container={container ?? defaultContainer} {...props} />;
}

function DrawerTrigger(props: React.ComponentProps<typeof BaseDrawerTrigger>) {
  return <BaseDrawerTrigger {...props} />;
}

function DrawerClose(props: React.ComponentProps<typeof BaseDrawerClose>) {
  return <BaseDrawerClose {...props} />;
}

function DrawerHandle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseDrawerHandle>, "className"> & { className?: string }) {
  return (
    <BaseDrawerHandle
      className={cn("mx-auto my-2 h-1 w-9 rounded-full bg-border-strong", className)}
      {...props}
    />
  );
}

function DrawerBackdrop({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseDrawerBackdrop>, "className"> & { className?: string }) {
  return (
    <BaseDrawerBackdrop
      className={cn(
        "fixed inset-0 z-40 bg-overlay backdrop-blur-[8px] transition-opacity duration-200",
        className,
      )}
      {...props}
    />
  );
}

function DrawerContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: Omit<React.ComponentProps<typeof BaseDrawerContent>, "className" | "children"> & {
  className?: string;
  children?: React.ReactNode;
  showCloseButton?: boolean;
}) {
  return (
    <>
      <DrawerBackdrop />
      <BaseDrawerContent
        className={cn(
          "glass-panel-strong relative z-40 flex flex-col gap-4 shadow-float outline-none",
          "data-[side=right]:m-2 data-[side=right]:h-[calc(100dvh-1rem)] data-[side=right]:w-[calc(100%-1rem)] data-[side=right]:max-w-md data-[side=right]:rounded-3xl",
          "data-[side=left]:m-2 data-[side=left]:h-[calc(100dvh-1rem)] data-[side=left]:w-[calc(100%-1rem)] data-[side=left]:max-w-md data-[side=left]:rounded-3xl",
          "data-[side=bottom]:mx-auto data-[side=bottom]:max-h-[88dvh] data-[side=bottom]:w-full data-[side=bottom]:max-w-lg data-[side=bottom]:rounded-t-3xl",
          "data-[side=top]:mx-auto data-[side=top]:max-h-[88dvh] data-[side=top]:w-full data-[side=top]:max-w-lg data-[side=top]:rounded-b-3xl",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <BaseDrawerClose
            aria-label="关闭"
            className="absolute top-4 right-4 flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <X className="size-4" />
          </BaseDrawerClose>
        )}
      </BaseDrawerContent>
    </>
  );
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-header"
      className={cn("flex flex-col gap-1 p-5", className)}
      {...props}
    />
  );
}

function DrawerFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-footer"
      className={cn("mt-auto flex flex-col gap-2 p-5 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  );
}

function DrawerTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseDrawerTitle>, "className"> & { className?: string }) {
  return (
    <BaseDrawerTitle
      className={cn("text-lg font-medium tracking-tight text-heading", className)}
      {...props}
    />
  );
}

function DrawerDescription({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseDrawerDescription>, "className"> & {
  className?: string;
}) {
  return (
    <BaseDrawerDescription className={cn("text-sm text-muted-foreground", className)} {...props} />
  );
}

export {
  Drawer,
  Drawer as Sheet,
  DrawerBackdrop,
  DrawerClose,
  DrawerClose as SheetClose,
  DrawerContent,
  DrawerContent as SheetContent,
  DrawerDescription,
  DrawerDescription as SheetDescription,
  DrawerFooter,
  DrawerFooter as SheetFooter,
  DrawerHandle,
  DrawerHeader,
  DrawerHeader as SheetHeader,
  DrawerTitle,
  DrawerTitle as SheetTitle,
  DrawerTrigger,
  DrawerTrigger as SheetTrigger,
};
