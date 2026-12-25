import {
  Select as BaseSelect,
  SelectContent as BaseSelectContent,
  SelectItem as BaseSelectItem,
  SelectItemIndicator as BaseSelectItemIndicator,
  SelectLabel as BaseSelectLabel,
  SelectTrigger as BaseSelectTrigger,
  SelectValue as BaseSelectValue,
} from "@ui-sdk/react/select";
import { Check, ChevronDown } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Select<T extends string = string>({
  container,
  ...props
}: React.ComponentProps<typeof BaseSelect<T>>) {
  const defaultContainer = typeof document !== "undefined" ? document.body : undefined;
  return <BaseSelect<T> container={container ?? defaultContainer} {...props} />;
}

function SelectLabel({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseSelectLabel>, "className"> & { className?: string }) {
  return (
    <BaseSelectLabel
      className={cn("text-[12px] font-medium text-foreground/80", className)}
      {...props}
    />
  );
}

function SelectTrigger({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof BaseSelectTrigger>, "className"> & {
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <BaseSelectTrigger
      className={cn(
        "inline-flex h-8 min-w-0 max-w-full overflow-hidden items-center justify-between gap-1.5 rounded-full border border-glass-border bg-white/80 px-3 text-[13px] font-medium text-heading shadow-soft backdrop-blur-md transition-colors outline-none hover:bg-white focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronDown size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
    </BaseSelectTrigger>
  );
}

function SelectValue({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseSelectValue>, "className"> & { className?: string }) {
  return (
    <BaseSelectValue
      className={cn("min-w-0 flex-1 truncate whitespace-nowrap text-left", className)}
      {...props}
    />
  );
}

function SelectContent({
  className,
  sideOffset = 6,
  ...props
}: Omit<React.ComponentProps<typeof BaseSelectContent>, "className"> & { className?: string }) {
  return (
    <BaseSelectContent
      sideOffset={sideOffset}
      className={cn(
        "pointer-events-auto z-30 min-w-[9rem] max-h-[var(--available-height,280px)] animate-fade overflow-y-auto rounded-xl border border-glass-border bg-popover p-1 text-foreground shadow-float backdrop-blur-md outline-none",
        className,
      )}
      {...props}
    />
  );
}

function SelectItem({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof BaseSelectItem>, "className"> & {
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <BaseSelectItem
      className={cn(
        "relative flex min-h-8 cursor-default items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-[13px] outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-45 data-[highlighted]:bg-secondary data-[selected]:font-medium data-[selected]:text-heading",
        className,
      )}
      {...props}
    >
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <BaseSelectItemIndicator className="shrink-0 text-brand">
        <Check size={13} aria-hidden="true" />
      </BaseSelectItemIndicator>
    </BaseSelectItem>
  );
}

export { Select, SelectContent, SelectItem, SelectLabel, SelectTrigger, SelectValue };
