import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const tones = {
  muted: "text-muted-foreground",
  success: "text-success",
  warning: "text-warning",
  error: "text-destructive",
  info: "text-info",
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
