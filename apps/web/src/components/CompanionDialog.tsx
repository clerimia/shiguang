import type { Companion } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "./toast";
import { Field, Modal, Spinner } from "./ui";

interface CompanionDialogProps {
  open: boolean;
  mode: "onboarding" | "settings";
  companion: Companion | null;
  onClose: () => void;
}

export const CompanionDialog = (props: CompanionDialogProps) =>
  props.open ? <CompanionForm {...props} /> : null;

const CompanionForm = ({ open, mode, companion, onClose }: CompanionDialogProps) => {
  const [name, setName] = useState(companion?.name ?? "");
  const [briefingTime, setBriefingTime] = useState(companion?.briefing_time ?? "07:30");
  const [quietMode, setQuietMode] = useState(companion?.quiet_mode ?? true);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const mutation = useMutation({
    mutationFn: () =>
      api.updateCompanion({
        name: name.trim(),
        briefing_time: briefingTime,
        quiet_mode: quietMode,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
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
    </Modal>
  );
};
