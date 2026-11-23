import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { cn, statusLabel, statusTone } from "../lib/utils";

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

export const Wordmark = ({ compact = false }: { compact?: boolean }) => (
  <div className="flex items-center gap-2.5">
    <LogoMark size={compact ? 26 : 32} />
    <div className="leading-none">
      <div className="font-display text-[22px] font-semibold tracking-[0.12em] text-ink">拾光</div>
      {!compact && (
        <div className="mt-1 text-[10px] tracking-[0.28em] text-ink-faint uppercase">ShiGuang</div>
      )}
    </div>
  </div>
);

export const PageHeader = ({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) => (
  <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
    <div>
      {eyebrow && (
        <div className="mb-1.5 text-[11px] font-medium tracking-[0.22em] text-amber uppercase">
          {eyebrow}
        </div>
      )}
      <h1 className="font-display text-[28px] leading-tight font-semibold text-ink md:text-[34px]">
        {title}
      </h1>
      {description && <p className="mt-2 max-w-2xl text-sm text-ink-mute">{description}</p>}
    </div>
    {actions && <div className="flex items-center gap-2">{actions}</div>}
  </header>
);

export const StatusPill = ({ status, className }: { status: string; className?: string }) => (
  <span className={cn("chip", statusTone(status), className)}>
    <span className="size-1.5 rounded-full bg-current opacity-70" />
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
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
}) => (
  <div className="flex flex-col items-center justify-center rounded-[var(--radius-card)] border border-dashed border-line-strong/70 px-6 py-16 text-center">
    {icon && <div className="mb-4 text-ink-faint">{icon}</div>}
    <h3 className="font-display text-lg font-medium text-ink">{title}</h3>
    {description && <p className="mt-2 max-w-sm text-sm leading-6 text-ink-mute">{description}</p>}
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
  useEffect(() => {
    if (!open) return;
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handle);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", handle);
      document.body.style.overflow = previous;
    };
  }, [open, onClose]);

  if (!open) return null;
  const width = size === "sm" ? "max-w-sm" : size === "lg" ? "max-w-2xl" : "max-w-lg";
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-6">
      <button
        type="button"
        aria-label="关闭"
        className="absolute inset-0 bg-ink/25 backdrop-blur-[2px]"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          "animate-rise relative z-10 w-full rounded-t-[1.75rem] border border-line bg-paper-card shadow-[var(--shadow-float)] sm:rounded-[1.5rem]",
          width,
        )}
      >
        {title && (
          <div className="flex items-center justify-between border-b border-line/70 px-5 py-4">
            <h2 className="font-display text-lg font-semibold text-ink">{title}</h2>
            <button
              type="button"
              onClick={onClose}
              className="rounded-full p-1.5 text-ink-mute transition-colors hover:bg-paper-deep hover:text-ink"
              aria-label="关闭"
            >
              <X size={17} />
            </button>
          </div>
        )}
        <div className="max-h-[75dvh] overflow-y-auto px-5 py-5">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-line/70 px-5 py-4">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};

export const Field = ({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) => (
  <label className="mb-4 block">
    <span className="label">{label}</span>
    {children}
    {hint && <span className="mt-1.5 block text-[11px] leading-5 text-ink-faint">{hint}</span>}
  </label>
);

export const StatusDot = ({ online }: { online: boolean }) => (
  <span
    className={cn(
      "inline-flex size-2 rounded-full",
      online ? "animate-breathe bg-moss" : "bg-ink-faint/60",
    )}
    title={online ? "实时连接正常" : "实时连接断开"}
  />
);
