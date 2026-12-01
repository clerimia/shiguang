import { diffLines } from "diff";
import { useMemo } from "react";
import { cn } from "@/lib/utils";

export const DiffView = ({
  prev,
  next,
  className,
}: {
  prev: string | null;
  next: string | null;
  className?: string;
}) => {
  const parts = useMemo(() => diffLines(prev ?? "", next ?? ""), [prev, next]);
  return (
    <div className={cn("max-h-[55vh] overflow-auto font-mono text-[12px] leading-5", className)}>
      {parts.map((part, index) => (
        <div
          key={index}
          className={cn(
            "px-3 py-1 whitespace-pre-wrap",
            part.added && "bg-success-soft/80 text-success",
            part.removed && "bg-danger-soft/80 text-destructive",
            !part.added && !part.removed && "text-muted-foreground",
          )}
        >
          {part.value}
        </div>
      ))}
    </div>
  );
};
