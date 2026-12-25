import {
  Dialog as BaseDialog,
  DialogBackdrop as BaseDialogBackdrop,
  DialogClose as BaseDialogClose,
  DialogContent as BaseDialogContent,
  DialogDescription as BaseDialogDescription,
  DialogTitle as BaseDialogTitle,
  DialogTrigger as BaseDialogTrigger,
} from "@ui-sdk/react/dialog";
import { X } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Dialog({ container, ...props }: React.ComponentProps<typeof BaseDialog>) {
  const defaultContainer = typeof document !== "undefined" ? document.body : undefined;
  return <BaseDialog container={container ?? defaultContainer} {...props} />;
}

function DialogTrigger(props: React.ComponentProps<typeof BaseDialogTrigger>) {
  return <BaseDialogTrigger {...props} />;
}

function DialogClose(props: React.ComponentProps<typeof BaseDialogClose>) {
  return <BaseDialogClose {...props} />;
}

function DialogBackdrop({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseDialogBackdrop>, "className"> & {
  className?: string;
}) {
  return (
    <BaseDialogBackdrop
      className={cn(
        "fixed inset-0 z-40 bg-overlay backdrop-blur-[8px] transition-opacity duration-200",
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: Omit<React.ComponentProps<typeof BaseDialogContent>, "className" | "children"> & {
  className?: string;
  children?: React.ReactNode;
  showCloseButton?: boolean;
}) {
  return (
    <>
      <DialogBackdrop />
      <BaseDialogContent
        className={cn(
          "fixed inset-0 z-40 m-auto grid h-fit max-h-[85dvh] w-[calc(100%-2rem)] max-w-[540px] animate-rise gap-4 rounded-2xl border border-glass-border bg-modal-surface p-6 text-sm text-foreground shadow-float outline-none",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <BaseDialogClose
            aria-label="关闭"
            className="absolute top-4 right-4 flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <X className="size-4" />
          </BaseDialogClose>
        )}
      </BaseDialogContent>
    </>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="dialog-header" className={cn("flex flex-col gap-1.5", className)} {...props} />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  );
}

function DialogTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseDialogTitle>, "className"> & { className?: string }) {
  return (
    <BaseDialogTitle
      className={cn("text-lg leading-tight font-medium tracking-tight text-heading", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseDialogDescription>, "className"> & {
  className?: string;
}) {
  return (
    <BaseDialogDescription
      className={cn("text-sm leading-5 text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
};
