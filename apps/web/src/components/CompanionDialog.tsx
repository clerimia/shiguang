import type { Companion, CostTier, ModelTier } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "./toast";
import { Field, Modal, Spinner } from "./ui";
import { cn } from "../lib/utils";

interface CompanionDialogProps {
  open: boolean;
  mode: "onboarding" | "settings";
  companion: Companion | null;
  onClose: () => void;
}

const MODEL_TIERS: Array<{ value: ModelTier; label: string }> = [
  { value: "fast", label: "快" },
  { value: "balanced", label: "均衡" },
  { value: "deep", label: "深" },
];

const COST_TIERS: Array<{ value: CostTier; label: string }> = [
  { value: "economy", label: "省" },
  { value: "standard", label: "标准" },
  { value: "premium", label: "足" },
];

const ChipGroup = <T extends string>({
  value,
  options,
  onChange,
}: {
  value: T | null;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T | null) => void;
}) => (
  <div className="flex flex-wrap gap-1.5">
    <button
      type="button"
      className={cn(
        "rounded-full px-3 py-1 text-xs transition-colors",
        value === null ? "bg-white text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
      onClick={() => onChange(null)}
    >
      跟随默认
    </button>
    {options.map((option) => (
      <button
        key={option.value}
        type="button"
        className={cn(
          "rounded-full px-3 py-1 text-xs transition-colors",
          value === option.value
            ? "bg-white text-foreground"
            : "text-muted-foreground hover:text-foreground",
        )}
        onClick={() => onChange(option.value)}
      >
        {option.label}
      </button>
    ))}
  </div>
);

export const CompanionDialog = (props: CompanionDialogProps) =>
  props.open ? <CompanionForm {...props} /> : null;

const CompanionForm = ({ open, mode, companion, onClose }: CompanionDialogProps) => {
  const [name, setName] = useState(companion?.name ?? "");
  const [briefingTime, setBriefingTime] = useState(companion?.briefing_time ?? "07:30");
  const [quietMode, setQuietMode] = useState(companion?.quiet_mode ?? true);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const profile = useQuery({ queryKey: ["profile"], queryFn: api.profileSettings });
  const [modelTier, setModelTier] = useState<ModelTier | null>(null);
  const [costTier, setCostTier] = useState<CostTier | null>(null);
  useEffect(() => {
    if (!profile.data) return;
    setModelTier(profile.data.model_tier);
    setCostTier(profile.data.cost_tier);
  }, [profile.data]);

  const mutation = useMutation({
    mutationFn: async () => {
      const updated = await api.updateCompanion({
        name: name.trim(),
        briefing_time: briefingTime,
        quiet_mode: quietMode,
      });
      await api.updateProfileSettings({
        model_tier: modelTier,
        cost_tier: costTier,
      });
      return updated;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
      void queryClient.invalidateQueries({ queryKey: ["profile"] });
      toast(mode === "onboarding" ? "助手已就位" : "已保存", "success");
      onClose();
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const onboarding = mode === "onboarding";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={onboarding ? "命名助手" : "助手设置"}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="brand"
            disabled={!name.trim() || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? <Spinner /> : null}
            {onboarding ? "开始" : "保存"}
          </Button>
        </>
      }
    >
      <Field label="名字">
        <Input
          value={name}
          maxLength={40}
          autoFocus
          placeholder="拾光"
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field label="晨间简报时间">
        <Input
          type="time"
          value={briefingTime}
          onChange={(event) => setBriefingTime(event.target.value)}
        />
      </Field>
      <div className="flex items-center justify-between py-1">
        <label htmlFor="quiet-mode" className="text-[13px] text-foreground/75">
          默认保持安静
        </label>
        <Switch id="quiet-mode" checked={quietMode} onCheckedChange={setQuietMode} />
      </div>
      {!onboarding && (
        <>
          <Field label="模型档">
            <ChipGroup
              value={modelTier}
              options={MODEL_TIERS}
              onChange={(value) => setModelTier(value)}
            />
          </Field>
          <Field label="成本档">
            <ChipGroup
              value={costTier}
              options={COST_TIERS}
              onChange={(value) => setCostTier(value)}
            />
          </Field>
        </>
      )}
    </Modal>
  );
};
