import type { Companion, CostTier, ModelTier } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { api } from "../lib/api";
import { useSelfBootstrap } from "../lib/auth";
import { scopedKey, useCare } from "../lib/care";
import { useToast } from "./toast";
import { Modal, Spinner } from "./ui";

interface CompanionDialogProps {
  open: boolean;
  mode: "onboarding" | "settings";
  companion: Companion | null;
  onClose: () => void;
  onLogout?: () => void;
  logoutPending?: boolean;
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

export const CompanionDialog = (props: CompanionDialogProps) =>
  props.open ? <CompanionForm {...props} /> : null;

const CompanionForm = ({
  open,
  mode,
  companion,
  onClose,
  onLogout,
  logoutPending,
}: CompanionDialogProps) => {
  const [name, setName] = useState(companion?.name ?? "");
  const [briefingTime, setBriefingTime] = useState(companion?.briefing_time ?? "07:30");
  const [quietMode, setQuietMode] = useState(companion?.quiet_mode ?? true);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const selfBootstrap = useSelfBootstrap();
  const { viewMemberId, viewScope } = useCare();
  const isAdmin = selfBootstrap.data?.me.role === "admin";
  const onboarding = mode === "onboarding";

  const profile = useQuery({
    queryKey: scopedKey("profile", viewMemberId),
    queryFn: api.profileSettings,
    enabled: !onboarding && isAdmin,
  });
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
      if (!onboarding && isAdmin) {
        await api.updateProfileSettings({
          model_tier: modelTier,
          cost_tier: costTier,
        });
      }
      return updated;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bootstrap", viewScope] });
      void queryClient.invalidateQueries({ queryKey: scopedKey("profile", viewMemberId) });
      toast(onboarding ? "助手已就位" : "已保存", "success");
      onClose();
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={onboarding ? "命名助手" : "设置"}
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
      <div className="space-y-4">
        <div className="divide-y divide-border overflow-hidden rounded-[16px] bg-white shadow-soft">
          <label className="flex items-center justify-between gap-4 px-4 py-3">
            <span className="shrink-0 text-[14px] text-heading">名字</span>
            <Input
              value={name}
              maxLength={40}
              autoFocus
              placeholder="拾光"
              className="h-8 max-w-48 border-0 bg-transparent px-0 text-right shadow-none focus-visible:bg-transparent focus-visible:ring-0"
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <label className="flex items-center justify-between gap-4 px-4 py-3">
            <span className="shrink-0 text-[14px] text-heading">晨间简报</span>
            <Input
              type="time"
              value={briefingTime}
              className="h-8 w-auto border-0 bg-transparent px-0 text-right shadow-none focus-visible:bg-transparent focus-visible:ring-0"
              onChange={(event) => setBriefingTime(event.target.value)}
            />
          </label>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <label htmlFor="quiet-mode" className="text-[14px] text-heading">
              默认保持安静
            </label>
            <Switch id="quiet-mode" checked={quietMode} onCheckedChange={setQuietMode} />
          </div>
        </div>

        {!onboarding && isAdmin && (
          <div className="divide-y divide-border overflow-hidden rounded-[16px] bg-white shadow-soft">
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <span className="shrink-0 text-[14px] text-heading">模型档</span>
              <RadioChipGroup
                aria-label="模型档"
                defaultLabel="默认"
                value={modelTier}
                options={MODEL_TIERS}
                onChange={(value) => setModelTier(value)}
              />
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <span className="shrink-0 text-[14px] text-heading">成本档</span>
              <RadioChipGroup
                aria-label="成本档"
                defaultLabel="默认"
                value={costTier}
                options={COST_TIERS}
                onChange={(value) => setCostTier(value)}
              />
            </div>
          </div>
        )}

        {!onboarding && onLogout && (
          <button
            type="button"
            disabled={logoutPending}
            onClick={onLogout}
            className="w-full rounded-[16px] bg-white py-3 text-center text-[14px] font-medium text-destructive shadow-soft transition-colors hover:bg-white/80 disabled:opacity-45"
          >
            {logoutPending ? "正在退出…" : "退出登录"}
          </button>
        )}
      </div>
    </Modal>
  );
};
