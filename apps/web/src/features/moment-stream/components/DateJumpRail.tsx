import { useEffect, useState, type RefObject } from "react";
import { formatShortDayRailLabel } from "@/lib/stream-helpers";
import { cn } from "@/lib/utils";

export function DateJumpRail({
  dayKeys,
  scrollRef,
}: {
  dayKeys: string[];
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const [activeKey, setActiveKey] = useState<string>(dayKeys[0] ?? "");

  useEffect(() => {
    setActiveKey((current) => (dayKeys.includes(current) ? current : (dayKeys[0] ?? "")));
  }, [dayKeys]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || dayKeys.length < 3 || typeof IntersectionObserver === "undefined") return;

    const sections = Array.from(root.querySelectorAll<HTMLElement>("[data-stream-day]"));
    if (sections.length === 0) return;

    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.streamDay;
          if (!key) continue;
          if (entry.isIntersecting) visible.add(key);
          else visible.delete(key);
        }
        const firstVisible = dayKeys.find((k) => visible.has(k));
        if (firstVisible) setActiveKey(firstVisible);
      },
      { root, rootMargin: "-10% 0px -65% 0px", threshold: 0 },
    );

    for (const section of sections) observer.observe(section);
    return () => observer.disconnect();
  }, [dayKeys, scrollRef]);

  if (dayKeys.length < 3) return null;

  const jumpTo = (key: string) => {
    const root = scrollRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>(`[data-stream-day="${key}"]`);
    if (target) {
      setActiveKey(key);
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  return (
    <nav
      aria-label="日期快速跳转"
      className="no-scrollbar pointer-events-auto absolute top-1/2 right-2 z-10 hidden max-h-[62%] -translate-y-1/2 flex-col items-end gap-1 overflow-y-auto py-1 lg:flex"
    >
      {dayKeys.map((key) => {
        const active = key === activeKey;
        return (
          <button
            key={key}
            type="button"
            aria-current={active ? "location" : undefined}
            onClick={() => jumpTo(key)}
            className={cn(
              "rounded-full px-2 py-0.5 text-[11px] leading-4 whitespace-nowrap tabular-nums transition-colors",
              active
                ? "bg-primary font-medium text-primary-foreground shadow-soft"
                : "bg-white/65 text-muted-foreground hover:bg-white hover:text-heading",
            )}
          >
            {formatShortDayRailLabel(key)}
          </button>
        );
      })}
    </nav>
  );
}
