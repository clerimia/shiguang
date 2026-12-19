import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export function SectionTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
      <h2 className="min-w-0 truncate text-[12px] font-medium text-muted-foreground">{title}</h2>
      {children}
    </div>
  );
}

export function Card({ children }: { children: ReactNode }) {
  return (
    <section className="divide-y divide-border rounded-[20px] bg-white shadow-soft">
      {children}
    </section>
  );
}

export function FormRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3 text-[14px] text-heading @min-[680px]/settings:grid @min-[680px]/settings:grid-cols-[112px_minmax(0,1fr)] @min-[680px]/settings:items-center @min-[680px]/settings:gap-3">
      <span>{label}</span>
      {children}
    </div>
  );
}

export function SwitchRow({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex min-h-12 items-center justify-between gap-4 px-4 py-3 text-[14px] text-heading">
      {label}
      <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </label>
  );
}

const tones = {
  muted: "text-muted-foreground",
  success: "text-success",
  warning: "text-warning",
  error: "text-destructive",
  info: "text-info",
  care: "text-warm",
};
export function Status({
  tone = "muted",
  children,
}: {
  tone?: keyof typeof tones;
  children: ReactNode;
}) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-xs", tones[tone])}>
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full bg-current",
          tone === "muted" && "opacity-45",
        )}
      />
      <span className="truncate">{children}</span>
    </span>
  );
}

export function LoadingRows() {
  return (
    <div aria-label="加载中" className="space-y-3 p-4">
      {[1, 2, 3, 4].map((row) => (
        <Skeleton key={row} className="h-9" />
      ))}
    </div>
  );
}

export function Retry({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <Status tone="error">加载失败</Status>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        重试
      </Button>
    </div>
  );
}
