import * as React from "react";
import { cn } from "@/lib/utils";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-20 w-full resize-none rounded-xl border border-input bg-white/70 px-4 py-3 text-sm leading-6 text-foreground transition-[color,box-shadow,background-color] outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring/50 focus-visible:bg-white focus-visible:ring-[3px] focus-visible:ring-ring/15 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
