import { AVATAR_PRESET_IDS, type AvatarPresetId, type AvatarRef } from "@shiguang/shared";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

const DEFAULT_BOT_AVATAR: AvatarRef = { kind: "preset", id: "sky-1" };
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const ALLOWED_AVATAR_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

const SKY_PRESETS: readonly AvatarPresetId[] = [
  "sky-1",
  "sky-2",
  "sky-3",
  "sky-4",
  "sky-5",
  "sky-6",
];

const WARM_PRESETS: readonly AvatarPresetId[] = [
  "warm-1",
  "warm-2",
  "warm-3",
  "warm-4",
  "warm-5",
  "warm-6",
];

const AVATAR_PRESET_LABELS: Record<AvatarPresetId, string> = {
  "sky-1": "山间",
  "sky-2": "海湾",
  "sky-3": "云霞",
  "sky-4": "林间",
  "sky-5": "暮色",
  "sky-6": "初阳",
  "warm-1": "小狐",
  "warm-2": "黑猫",
  "warm-3": "白兔",
  "warm-4": "小犬",
  "warm-5": "小熊",
  "warm-6": "小鸟",
};

const PRESET_SET = new Set<string>(AVATAR_PRESET_IDS);

const isPresetAvatarId = (value: string): value is AvatarPresetId => PRESET_SET.has(value);

const avatarGroupIndexFor = (avatar?: AvatarRef | null): 0 | 1 => {
  if (avatar?.kind === "preset" && avatar.id.startsWith("warm-")) return 1;
  return 0;
};

const SKY_BG = [
  "rgb(218 228 238)",
  "rgb(172 205 236)",
  "rgb(238 215 198)",
  "rgb(191 211 196)",
  "rgb(203 196 220)",
  "rgb(245 227 188)",
] as const;

const SKY_HILL = [
  "rgb(104 128 152)",
  "rgb(84 126 154)",
  "rgb(154 122 118)",
  "rgb(92 126 106)",
  "rgb(102 96 130)",
  "rgb(166 132 94)",
] as const;

const WARM_BG = [
  "rgb(238 215 183)",
  "rgb(184 206 218)",
  "rgb(234 206 198)",
  "rgb(191 210 190)",
  "rgb(209 201 224)",
  "rgb(245 226 178)",
] as const;

const WARM_COLOR = [
  "rgb(181 120 68)",
  "rgb(60 59 65)",
  "rgb(255 255 255)",
  "rgb(219 196 155)",
  "rgb(130 116 142)",
  "rgb(248 244 224)",
] as const;

const WARM_EARS = [
  "M20 51L18 13 43 35M57 35L82 13 80 51",
  "M16 55L23 19 45 32M55 32L79 19 84 55",
  "M29 44Q12 4 28 5Q40 5 44 40M55 40Q67 2 79 7Q85 20 70 47",
  "M17 54Q1 22 28 19L44 41M55 42L78 17Q98 14 82 60",
  "M16 53Q2 9 35 28L50 40 65 28Q98 9 84 53",
  "M50 42Q28 10 50 16L56 27 68 20 62 40",
] as const;

const SKY_SUN_X = [64, 34, 55, 42, 58, 30] as const;

export function SunWaterMark({ size = 96, className }: { size?: number; className?: string }) {
  const height = Math.round(size * (96 / 112));
  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 112 96"
      aria-hidden="true"
      className={cn("block shrink-0", className)}
    >
      <circle cx="54" cy="46" r="46" fill="rgb(255 255 255)" opacity="0.22" />
      <circle cx="54" cy="46" r="34" fill="rgb(255 255 255)" opacity="0.28" />
      <circle cx="54" cy="46" r="22" fill="rgb(255 255 255)" opacity="0.34" />
      <g fill="none" stroke="rgb(255 255 255)" strokeWidth="3.5" strokeLinecap="round">
        <path d="M29 57a25 25 0 1 1 50 0" />
        <path d="M54 19v-8M29 29l-6-6M79 29l6-6M19 51h-7M89 51h7M22 62h64M36 72h36M47 81h14" />
      </g>
    </svg>
  );
}

function PresetAvatarSvg({
  id,
  size,
  className,
}: {
  id: AvatarPresetId;
  size: number;
  className?: string;
}) {
  const isWarm = id.startsWith("warm-");
  const idx = Math.max(0, Math.min(5, Number(id.split("-")[1] ?? "1") - 1));
  const ink = "rgb(60 59 65)";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      className={cn("block shrink-0 overflow-hidden rounded-full", className)}
    >
      {isWarm ? (
        <>
          <rect width="100" height="100" fill={WARM_BG[idx]} />
          <path d={WARM_EARS[idx]} fill={WARM_COLOR[idx]} />
          <ellipse cx="50" cy="68" rx="36" ry="39" fill={WARM_COLOR[idx]} />
          <ellipse
            cx="50"
            cy="69"
            rx="27"
            ry="21"
            fill="rgb(255 255 255)"
            opacity={idx === 1 ? "0.2" : "0.63"}
          />
          <g fill={idx === 1 ? "rgb(255 255 255)" : ink}>
            <ellipse cx="38" cy="58" rx="2.6" ry="3.6" />
            <ellipse cx="62" cy="58" rx="2.6" ry="3.6" />
            <path d="M46 66Q50 63 54 66Q50 73 46 66" />
          </g>
          <path
            d="M45 72q5 5 10 0"
            fill="none"
            stroke={idx === 1 ? "rgb(255 255 255)" : ink}
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </>
      ) : (
        <>
          <rect width="100" height="100" fill={SKY_BG[idx]} />
          <circle
            cx={SKY_SUN_X[idx]}
            cy={27 + idx * 3}
            r={12 + idx}
            fill="rgb(255 255 255)"
            opacity="0.92"
          />
          <path d={`M0 65L${16 + 10 * idx} 35 90 90H0`} fill={SKY_HILL[idx]} opacity="0.34" />
          <path
            d={`M-10 83Q40 ${25 + 6 * idx} 110 65V100H-10`}
            fill={SKY_HILL[idx]}
            opacity="0.72"
          />
          <path d="M0 80Q50 71 106 88V110H0" fill="rgb(255 255 255)" opacity="0.68" />
        </>
      )}
    </svg>
  );
}

export interface BotAvatarProps {
  avatar?: AvatarRef | null;
  avatarUrl?: string | null;
  name?: string;
  size?: number;
  showFallbackSilhouette?: boolean;
  className?: string;
}

export function BotAvatar({
  avatar,
  avatarUrl,
  name,
  size = 40,
  showFallbackSilhouette = false,
  className,
}: BotAvatarProps) {
  const label = name?.trim() || "拾光";
  const style = { width: size, height: size };

  if (avatarUrl && (!avatar || avatar.kind === "upload")) {
    return (
      <Avatar style={style} className={cn("shrink-0 rounded-full", className)}>
        <AvatarImage src={avatarUrl} alt={label} />
        <AvatarFallback className="bg-warm-soft text-warm-ink">
          {showFallbackSilhouette ? (
            <SunWaterMark size={Math.round(size * 0.72)} />
          ) : (
            <PresetAvatarSvg id="sky-1" size={size} />
          )}
        </AvatarFallback>
      </Avatar>
    );
  }

  if (avatar?.kind === "preset" && isPresetAvatarId(avatar.id)) {
    return (
      <span
        role="img"
        aria-label={label}
        style={style}
        className={cn("inline-flex shrink-0 overflow-hidden rounded-full", className)}
      >
        <PresetAvatarSvg id={avatar.id} size={size} className="size-full" />
      </span>
    );
  }

  if (showFallbackSilhouette) {
    return (
      <span
        role="img"
        aria-label={label}
        style={style}
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-full bg-white/25",
          className,
        )}
      >
        <SunWaterMark size={Math.round(size * 0.78)} />
      </span>
    );
  }

  return (
    <span
      role="img"
      aria-label={label}
      style={style}
      className={cn("inline-flex shrink-0 overflow-hidden rounded-full", className)}
    >
      <PresetAvatarSvg
        id={
          DEFAULT_BOT_AVATAR.kind === "preset" ? (DEFAULT_BOT_AVATAR.id as AvatarPresetId) : "sky-1"
        }
        size={size}
        className="size-full"
      />
    </span>
  );
}

function validateAvatarFile(file: File): string | null {
  if (!ALLOWED_AVATAR_TYPES.has(file.type)) {
    return "请选择 PNG、JPEG 或 WebP 图片";
  }
  if (file.size <= 0) return "头像文件为空";
  if (file.size > MAX_AVATAR_BYTES) return "请选择 2 MiB 以内的 PNG、JPEG 或 WebP。";
  return null;
}

export function BotAvatarPicker({
  value,
  previewUrl,
  onChange,
  layout = "welcome",
  disabled = false,
}: {
  value: AvatarRef;
  previewUrl?: string | null;
  onChange: (avatar: AvatarRef, avatarUrl: string | null) => void;
  layout?: "welcome" | "compact";
  disabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [group, setGroup] = useState<0 | 1>(() => avatarGroupIndexFor(value));
  const [error, setError] = useState("");
  const currentPresets: readonly AvatarPresetId[] = group === 1 ? WARM_PRESETS : SKY_PRESETS;

  useEffect(() => {
    if (value.kind === "preset") {
      const target = avatarGroupIndexFor(value);
      setGroup(target);
    }
  }, [value]);

  const upload = useMutation({
    mutationFn: (file: File) => api.uploadAvatar(file),
    onSuccess: (res) => {
      setError("");
      onChange({ kind: "upload", id: res.id }, res.avatar_url);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "上传失败");
    },
  });

  const busy = disabled || upload.isPending;

  const pickRandom = () => {
    const pool = currentPresets.filter(
      (presetId) => !(value.kind === "preset" && value.id === presetId),
    );
    const fallback: AvatarPresetId = currentPresets[0] ?? "sky-1";
    const chosen: AvatarPresetId = pool[Math.floor(Math.random() * pool.length)] ?? fallback;
    setError("");
    onChange({ kind: "preset", id: chosen }, null);
  };

  const handleFile = (file?: File) => {
    if (!file) return;
    const problem = validateAvatarFile(file);
    if (problem) {
      setError(problem);
      return;
    }
    setError("");
    upload.mutate(file);
  };

  const gridClass =
    layout === "welcome"
      ? "mx-auto grid w-full max-w-[420px] grid-cols-3 gap-3 sm:gap-5"
      : "grid grid-cols-6 gap-2";

  return (
    <div className={cn("min-w-0", layout === "welcome" ? "space-y-5" : "space-y-3")}>
      <div className={gridClass} role="group" aria-label="预设头像">
        {currentPresets.map((presetId) => {
          const selected = value.kind === "preset" && value.id === presetId;
          return (
            <button
              key={presetId}
              type="button"
              disabled={busy}
              aria-label={AVATAR_PRESET_LABELS[presetId]}
              aria-pressed={selected}
              onClick={() => {
                setError("");
                onChange({ kind: "preset", id: presetId }, null);
              }}
              className={cn(
                "mx-auto flex aspect-square w-full items-center justify-center rounded-full border-2 p-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-info disabled:opacity-45",
                layout === "welcome" ? "max-w-[104px]" : "max-w-[48px]",
                selected ? "border-info" : "border-transparent hover:bg-white/45",
              )}
            >
              <PresetAvatarSvg id={presetId} size={96} className="size-full" />
            </button>
          );
        })}
      </div>

      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5",
          layout === "welcome" ? "justify-center" : "justify-start",
        )}
      >
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => setGroup((prev) => (prev === 0 ? 1 : 0))}
        >
          换一组
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={pickRandom}>
          随机选择
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => inputRef.current?.click()}>
          {upload.isPending ? "上传中…" : value.kind === "upload" ? "更换图片" : "自选图片"}
        </Button>
        <input
          ref={inputRef}
          type="file"
          hidden
          accept="image/jpeg,image/png,image/webp"
          aria-label="上传头像图片"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            handleFile(file);
          }}
        />
      </div>

      {value.kind === "upload" && previewUrl && layout === "welcome" && (
        <div className="flex justify-center">
          <BotAvatar avatar={value} avatarUrl={previewUrl} name="自选头像" size={72} />
        </div>
      )}

      {error && (
        <p
          role="status"
          className={cn("text-xs text-destructive", layout === "welcome" && "text-center")}
        >
          {error}
        </p>
      )}
    </div>
  );
}
