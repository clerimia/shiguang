import type { AvatarSelection } from "@shiguang/shared";
import { ImagePlus, Shuffle } from "lucide-react";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { AvatarMark } from "./WelcomeChrome";
import { AVATARS, DEFAULT_BOT_NAME } from "../welcome-draft";

export function AvatarStep({
  botName,
  avatar,
  avatarUrl,
  avatarGroup,
  uploading,
  onSelectPreset,
  onCycleGroup,
  onRandomPreset,
  onUploadFile,
}: {
  botName: string;
  avatar: AvatarSelection;
  avatarUrl: string | null;
  avatarGroup: number;
  uploading: boolean;
  onSelectPreset: (id: string) => void;
  onCycleGroup: () => void;
  onRandomPreset: () => void;
  onUploadFile: (file?: File) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  return (
    <div className="space-y-6">
      <h1 className="text-3xl font-normal text-heading">
        给{botName || DEFAULT_BOT_NAME}挑个头像吧。
      </h1>
      <div className="grid grid-cols-3 gap-4">
        {AVATARS.slice(avatarGroup * 6, avatarGroup * 6 + 6).map((label, index) => {
          const id = avatarGroup * 6 + index;
          const pressed = avatar.kind === "preset" && avatar.id === String(id);
          return (
            <button
              type="button"
              key={label}
              aria-label={label}
              aria-pressed={pressed}
              className="mx-auto rounded-full p-1 transition data-[pressed=true]:ring-2 data-[pressed=true]:ring-brand"
              data-pressed={pressed}
              onClick={() => onSelectPreset(String(id))}
            >
              <AvatarMark avatar={{ kind: "preset", id: String(id) }} />
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="ghost" onClick={onCycleGroup}>
          换一组
        </Button>
        <Button variant="ghost" onClick={onRandomPreset}>
          <Shuffle />
          随机选择
        </Button>
        <Button variant="ghost" disabled={uploading} onClick={() => fileInput.current?.click()}>
          <ImagePlus />
          自选图片
        </Button>
        <input
          ref={fileInput}
          hidden
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={(event) => onUploadFile(event.target.files?.[0])}
        />
      </div>
      <div className="flex justify-center">
        <AvatarMark avatar={avatar} avatarUrl={avatarUrl} />
      </div>
    </div>
  );
}
