import {
  AlertDialog as BaseAlertDialog,
  AlertDialogBackdrop as BaseAlertDialogBackdrop,
  AlertDialogClose as BaseAlertDialogClose,
  AlertDialogContent as BaseAlertDialogContent,
  AlertDialogDescription as BaseAlertDialogDescription,
  AlertDialogTitle as BaseAlertDialogTitle,
  AlertDialogTrigger as BaseAlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog";
import type * as React from "react";
import { cn } from "@/lib/utils";

function AlertDialog(props: React.ComponentProps<typeof BaseAlertDialog>) {
  return <BaseAlertDialog {...props} />;
}

function AlertDialogTrigger(props: React.ComponentProps<typeof BaseAlertDialogTrigger>) {
  return <BaseAlertDialogTrigger {...props} />;
}

function AlertDialogClose(props: React.ComponentProps<typeof BaseAlertDialogClose>) {
  return <BaseAlertDialogClose {...props} />;
}

function AlertDialogBackdrop({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseAlertDialogBackdrop>, "className"> & {
  className?: string;
}) {
  return (
    <BaseAlertDialogBackdrop
      className={cn(
        "fixed inset-0 z-40 bg-overlay backdrop-blur-[8px] transition-opacity duration-200",
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogContent({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof BaseAlertDialogContent>, "className" | "children"> & {
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <>
      <AlertDialogBackdrop />
      <BaseAlertDialogContent
        className={cn(
          "fixed inset-0 z-40 m-auto grid h-fit max-h-[85dvh] w-[calc(100%-2rem)] max-w-sm animate-rise gap-4 rounded-2xl border border-glass-border bg-modal-surface p-6 text-sm text-foreground shadow-float outline-none",
          className,
        )}
        {...props}
      >
        {children}
      </BaseAlertDialogContent>
    </>
  );
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn("flex flex-col gap-1.5", className)}
      {...props}
    />
  );
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  );
}

function AlertDialogTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseAlertDialogTitle>, "className"> & {
  className?: string;
}) {
  return (
    <BaseAlertDialogTitle
      className={cn("text-lg leading-tight font-medium tracking-tight text-heading", className)}
      {...props}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseAlertDialogDescription>, "className"> & {
  className?: string;
}) {
  return (
    <BaseAlertDialogDescription
      className={cn("text-sm leading-6 text-foreground", className)}
      {...props}
    />
  );
}

export {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
};
