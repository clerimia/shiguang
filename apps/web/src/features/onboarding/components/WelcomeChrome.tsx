import type { AvatarSelection } from "@shiguang/shared";
import { ChevronLeft, ImagePlus, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getAvatarLabel, WELCOME_TOTAL_SCREENS } from "../welcome-draft";

export function AvatarMark({
  avatar,
  avatarUrl,
  size = "large",
}: {
  avatar: AvatarSelection;
  avatarUrl?: string | null;
  size?: "large" | "small";
}) {
  const label = getAvatarLabel(avatar);
  return avatar.kind === "upload" && avatarUrl ? (
    <img
      src={avatarUrl}
      alt={label}
      className={
        size === "large" ? "size-24 rounded-full object-cover" : "size-9 rounded-full object-cover"
      }
    />
  ) : (
    <span
      aria-label={label}
      className={`inline-flex items-center justify-center rounded-full bg-warm-soft text-warm-ink ${size === "large" ? "size-24 text-3xl" : "size-9 text-base"}`}
    >
      {avatar.kind === "preset" ? (
        <Sun aria-hidden size={size === "large" ? 36 : 18} />
      ) : (
        <ImagePlus aria-hidden size={size === "large" ? 32 : 16} />
      )}
    </span>
  );
}

export function WelcomeHeader({
  screen,
  onBack,
  onSkip,
  skipLabel = "跳过初见",
  disabled = false,
}: {
  screen: number;
  onBack: () => void;
  onSkip: () => void;
  skipLabel?: string;
  disabled?: boolean;
}) {
  return (
    <header className="safe-bottom flex items-center justify-between gap-3 px-4 pt-4 sm:px-8">
      <div className="size-10">
        {screen > 0 && (
          <Button variant="ghost" size="icon" aria-label="返回" onClick={onBack}>
            <ChevronLeft />
          </Button>
        )}
      </div>
      <span className="text-sm text-muted-foreground">
        {screen + 1} / {WELCOME_TOTAL_SCREENS}
      </span>
      <Button variant="ghost" aria-label={skipLabel} disabled={disabled} onClick={onSkip}>
        {skipLabel}
      </Button>
    </header>
  );
}
