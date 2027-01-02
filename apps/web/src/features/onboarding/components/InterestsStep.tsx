import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DEFAULT_BOT_NAME, MAX_INTERESTS, TOPICS } from "../welcome-draft";

export function InterestsStep({
  botName,
  interests,
  bio,
  customTopic,
  onToggleTopic,
  onBioChange,
  onCustomTopicChange,
  onAddCustomTopic,
  onOpenImport,
}: {
  botName: string;
  interests: string[];
  bio: string;
  customTopic: string;
  onToggleTopic: (topic: string) => void;
  onBioChange: (value: string) => void;
  onCustomTopicChange: (value: string) => void;
  onAddCustomTopic: () => void;
  onOpenImport: () => void;
}) {
  return (
    <div className="space-y-6">
      <h1 className="text-3xl leading-tight font-normal text-heading">
        最近什么事，
        <br />
        让你一聊就停不下来？
      </h1>
      <div className="flex flex-wrap gap-2">
        {TOPICS.map((topic) => {
          const selected = interests.includes(topic);
          return (
            <button
              type="button"
              key={topic}
              aria-pressed={selected}
              className={`rounded-full px-3 py-2 text-sm transition ${selected ? "bg-primary text-primary-foreground" : "bg-white/60 text-foreground hover:bg-white"}`}
              onClick={() => onToggleTopic(topic)}
            >
              {topic}
            </button>
          );
        })}
      </div>
      <Textarea
        aria-label="自我介绍"
        rows={3}
        maxLength={320}
        value={bio}
        onChange={(event) => onBioChange(event.target.value)}
        placeholder={`写给${botName || DEFAULT_BOT_NAME}的一句话`}
      />
      <div className="flex gap-2">
        <Input
          aria-label="一个话题"
          value={customTopic}
          maxLength={40}
          placeholder="自己添加"
          onValueChange={onCustomTopicChange}
        />
        <Button
          variant="secondary"
          disabled={!customTopic.trim() || interests.length >= MAX_INTERESTS}
          onClick={onAddCustomTopic}
        >
          添加
        </Button>
      </div>
      <Button variant="ghost" onClick={onOpenImport}>
        导入记忆
      </Button>
    </div>
  );
}
