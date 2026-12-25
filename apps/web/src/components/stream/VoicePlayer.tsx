import { Pause, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatDurationMs } from "@/lib/stream-helpers";
import { cn } from "@/lib/utils";

const BASE_BARS = [6, 12, 16, 9, 18, 13, 7, 17, 14, 8, 15, 10, 6, 11, 7];

const seededBars = (seed: string): number[] => {
  if (!seed) return BASE_BARS;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return BASE_BARS.map((height, idx) => {
    const jitter = ((hash >> (idx % 16)) & 3) - 1;
    return Math.max(4, Math.min(18, height + jitter));
  });
};

export function VoicePlayer({
  src,
  durationMs,
  seed = "",
  compact = false,
  className,
}: {
  src: string;
  durationMs?: number | null;
  seed?: string;
  compact?: boolean;
  className?: string;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [measuredMs, setMeasuredMs] = useState<number | null>(durationMs ?? null);
  const bars = useMemo(() => seededBars(seed || src), [seed, src]);

  useEffect(() => {
    setMeasuredMs(durationMs ?? null);
  }, [durationMs]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => {
      setPlaying(false);
      setCurrentMs(0);
    };
    const onTime = () => setCurrentMs(audio.currentTime * 1000);
    const onMeta = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setMeasuredMs(Math.round(audio.duration * 1000));
      }
    };
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("loadedmetadata", onMeta);
    return () => {
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("loadedmetadata", onMeta);
    };
  }, [src]);

  const toggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      void audio.play().catch(() => setPlaying(false));
    } else {
      audio.pause();
    }
  };

  const totalMs = measuredMs ?? durationMs ?? 0;
  const progress = totalMs > 0 ? Math.min(1, currentMs / totalMs) : 0;
  const activeBars = playing ? Math.max(1, Math.round(progress * bars.length)) : 0;

  return (
    <div
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "flex w-full items-center gap-2 rounded-full bg-muted px-2.5 py-1.5 text-xs",
        compact ? "max-w-[240px]" : "max-w-full",
        className,
      )}
    >
      <audio ref={audioRef} src={src} preload="metadata" className="hidden" />
      <button
        type="button"
        aria-label={playing ? "暂停语音" : "播放语音"}
        onClick={toggle}
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90"
      >
        {playing ? <Pause size={11} /> : <Play size={11} className="translate-x-[0.5px]" />}
      </button>
      <div className="flex h-4 min-w-0 flex-1 items-center gap-[3px]" aria-hidden="true">
        {bars.map((height, idx) => (
          <span
            key={idx}
            className={cn(
              "w-[3px] shrink-0 rounded-full transition-colors",
              playing && idx < activeBars ? "bg-brand" : "bg-foreground/30",
            )}
            style={{ height: `${Math.max(4, Math.round(height * 0.72))}px` }}
          />
        ))}
      </div>
      <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
        {formatDurationMs(playing ? currentMs : totalMs)}
      </span>
    </div>
  );
}
