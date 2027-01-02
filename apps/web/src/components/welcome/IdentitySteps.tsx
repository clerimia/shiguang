import type { AvatarSelection } from "@shiguang/shared";
import { Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AvatarMark } from "./WelcomeChrome";

export function OwnerNameStep({
  ownerName,
  onOwnerNameChange,
}: {
  ownerName: string;
  onOwnerNameChange: (value: string) => void;
}) {
  return (
    <div className="space-y-8">
      <Sun className="size-24 text-white/80" strokeWidth={1.5} />
      <h1 className="text-4xl leading-tight font-normal text-heading">
        嗨，初次见面。
        <br />
        我怎么称呼你？
      </h1>
      <Input
        aria-label="你的称呼"
        autoFocus
        maxLength={40}
        className="h-auto rounded-none border-0 border-b border-foreground/25 bg-transparent px-0 py-3 text-right text-3xl shadow-none focus-visible:border-brand focus-visible:ring-0"
        placeholder="你的名字"
        value={ownerName}
        onValueChange={onOwnerNameChange}
      />
    </div>
  );
}

export function BotNameStep({
  ownerName,
  botName,
  onBotNameChange,
  onRandomBotName,
}: {
  ownerName: string;
  botName: string;
  onBotNameChange: (value: string) => void;
  onRandomBotName: () => void;
}) {
  return (
    <div className="space-y-8">
      <Sun className="size-24 text-white/80" strokeWidth={1.5} />
      <h1 className="text-4xl leading-tight font-normal text-heading">
        {ownerName.trim() || "你"}，很高兴认识你。
        <br />
        你想怎么叫我？
      </h1>
      <Input
        aria-label="助手名字"
        maxLength={40}
        className="h-auto rounded-none border-0 border-b border-foreground/25 bg-transparent px-0 py-3 text-right text-3xl shadow-none focus-visible:border-brand focus-visible:ring-0"
        value={botName}
        onValueChange={onBotNameChange}
      />
      <Button variant="ghost" onClick={onRandomBotName}>
        换一个名字
      </Button>
    </div>
  );
}

export function StartStep({
  ownerName,
  avatar,
  avatarUrl,
}: {
  ownerName: string;
  avatar: AvatarSelection;
  avatarUrl: string | null;
}) {
  return (
    <div className="space-y-8">
      <AvatarMark avatar={avatar} avatarUrl={avatarUrl} />
      <h1 className="text-4xl leading-tight font-normal text-heading">
        {ownerName.trim() ? `${ownerName.trim()}，` : ""}我们从今天开始吧。
      </h1>
    </div>
  );
}
