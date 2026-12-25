import { Textarea as BaseTextarea } from "@ui-sdk/react/textarea";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Textarea({ className, ...props }: React.ComponentProps<typeof BaseTextarea>) {
  return (
    <BaseTextarea
      className={cn(
        "flex min-h-20 w-full resize-none rounded-xl border border-input bg-white/70 px-3.5 py-2.5 text-sm leading-5 text-foreground transition-[color,box-shadow,background-color] outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:bg-white focus-visible:ring-[3px] focus-visible:ring-ring/15 disabled:cursor-not-allowed disabled:opacity-45 aria-invalid:border-destructive aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
