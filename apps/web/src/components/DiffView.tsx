import { diffLines } from "diff";
import { useMemo } from "react";
import { cn } from "../lib/utils";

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
    <div
      className={cn(
        "max-h-[55vh] overflow-auto rounded-xl border border-line bg-paper-card/70 font-mono text-[12px] leading-5",
        className,
      )}
    >
      {parts.map((part, index) => (
        <div
          key={index}
          className={cn(
            "px-3 py-0.5 whitespace-pre-wrap",
            part.added && "bg-moss-wash/80 text-moss",
            part.removed && "bg-[#f5e2dc]/80 text-clay",
            !part.added && !part.removed && "text-ink-mute",
          )}
        >
          {part.value}
        </div>
      ))}
    </div>
  );
};
