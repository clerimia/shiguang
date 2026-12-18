import type { ReactNode } from "react";
import { cn, statusLabel, statusVariant, type StatusVariant } from "../lib/utils";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const LogoMark = ({ size = 30 }: { size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <circle cx="32" cy="29" r="11.5" stroke="#b8742a" strokeWidth="2.6" />
    <path
      d="M32 8v4M32 46v4M11 29h4M49 29h4M17 14l2.8 2.8M44.2 41.2 47 44M47 14l-2.8 2.8M19.8 41.2 17 44"
      stroke="#b8742a"
      strokeWidth="2.6"
      strokeLinecap="round"
    />
    <path d="M24 55h16" stroke="#5f6f52" strokeWidth="2.6" strokeLinecap="round" />
  </svg>
);

export const Wordmark = ({
  compact = false,
  name = "拾光",
}: {
  compact?: boolean;
  name?: string;
}) => (
  <div className="flex items-center gap-2">
    <LogoMark size={compact ? 22 : 28} />
    <div className="font-display text-[18px] leading-none font-medium tracking-[0.14em] text-heading">
      {name.trim() || "拾光"}
    </div>
  </div>
);

export const PageHeader = ({ title, actions }: { title: string; actions?: ReactNode }) => (
  <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
    <h1 className="text-[20px] leading-7 font-medium tracking-[-0.02em] text-balance text-heading">
      {title}
    </h1>
    {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
  </header>
);

export const SectionLabel = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <div
    className={cn(
      "text-[11px] leading-[14px] font-medium tracking-[0.12em] text-muted-foreground uppercase",
      className,
    )}
  >
    {children}
  </div>
);

const STATUS_TEXT: Record<StatusVariant, string> = {
  default: "text-foreground",
  secondary: "text-muted-foreground",
  outline: "text-muted-foreground",
  brand: "text-info",
  success: "text-success",
  warning: "text-warning",
  danger: "text-destructive",
  info: "text-info",
};

export const StatusPill = ({ status, className }: { status: string; className?: string }) => (
  <span
    className={cn(
      "inline-flex items-center gap-1.5 text-[11px] leading-[14px] font-medium",
      STATUS_TEXT[statusVariant(status)],
      className,
    )}
  >
    <span className="size-1.5 rounded-full bg-current opacity-75" />
    {statusLabel(status)}
  </span>
);

export const Spinner = ({ className }: { className?: string }) => (
  <span
    className={cn(
      "inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent",
      className,
    )}
    aria-label="加载中"
  />
);

export const EmptyState = ({
  icon,
  title,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  action?: ReactNode;
  className?: string;
}) => (
  <div
    className={cn("flex flex-col items-center justify-center px-6 py-16 text-center", className)}
  >
    {icon && <div className="mb-3 text-muted-foreground/60">{icon}</div>}
    <h3 className="text-[15px] leading-[22px] font-medium text-balance text-foreground/80">
      {title}
    </h3>
    {action && <div className="mt-5">{action}</div>}
  </div>
);

export const Modal = ({
  open,
  onClose,
  title,
  children,
  footer,
  size = "md",
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
}) => {
  const width = size === "sm" ? "max-w-sm" : size === "lg" ? "max-w-[720px]" : "max-w-[520px]";

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className={cn("max-h-[85dvh] gap-0 overflow-hidden p-0", width)}>
        <DialogHeader className="px-6 pt-6 pr-12">
          {title ? (
            <DialogTitle>{title}</DialogTitle>
          ) : (
            <DialogTitle className="sr-only">对话框</DialogTitle>
          )}
        </DialogHeader>
        <div className="max-h-[60dvh] overflow-y-auto px-6 py-4">{children}</div>
        {footer && <DialogFooter className="px-6 pb-6">{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
};

export const ConfirmDialog = ({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  variant = "destructive",
  pending = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: "destructive" | "brand";
  pending?: boolean;
  children?: ReactNode;
}) => (
  <AlertDialog
    open={open}
    onOpenChange={(next) => {
      if (!next && !pending) onClose();
    }}
  >
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
      </AlertDialogHeader>
      {children}
      <AlertDialogFooter>
        <Button variant="ghost" disabled={pending} onClick={onClose}>
          {cancelLabel}
        </Button>
        <Button variant={variant} disabled={pending} onClick={onConfirm}>
          {pending ? <Spinner /> : null} {confirmLabel}
        </Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
);

export const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className="mb-4 block">
    <span className="mb-1.5 flex items-center gap-2 text-[12px] leading-4 font-medium text-foreground/80 select-none">
      {label}
    </span>
    {children}
  </label>
);

export const StatusDot = ({ online }: { online: boolean }) => (
  <span
    className={cn(
      "inline-flex size-2 rounded-full",
      online ? "animate-breathe bg-success" : "bg-muted-foreground/40",
    )}
    title={online ? "实时连接正常" : "实时连接断开"}
  />
);
