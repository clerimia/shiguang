import type { Companion } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { useToast } from "./toast";
import { Field, Modal } from "./ui";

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
      title={onboarding ? "先给这位常驻者起个名字" : "助手设置"}
      footer={
        <>
          <button type="button" className="btn-ghost" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={!name.trim() || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? "保存中…" : onboarding ? "开始使用" : "保存"}
          </button>
        </>
      }
    >
      <p className="mb-5 text-sm leading-6 text-ink-mute">
        {onboarding
          ? "它会替你记住长期的事，也会在夜里安静整理。你随时可以修改记忆与它的行为准则。"
          : "修改会立刻生效，下一次唤醒时就会采用新的设定。"}
      </p>
      <Field label="助手名字" hint="一个你愿意长期称呼的名字，比如「阿拾」。">
        <input
          className="input"
          value={name}
          maxLength={40}
          autoFocus
          placeholder="拾光"
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="晨间简报时间" hint="Dreaming 若有高价值回顾，会在这个时间之后投递。">
          <input
            className="input"
            type="time"
            value={briefingTime}
            onChange={(event) => setBriefingTime(event.target.value)}
          />
        </Field>
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-paper/60 px-3.5 py-3">
          <input
            type="checkbox"
            className="mt-1 size-4 accent-[#b8742a]"
            checked={quietMode}
            onChange={(event) => setQuietMode(event.target.checked)}
          />
          <span>
            <span className="block text-sm font-medium text-ink">默认保持安静</span>
            <span className="mt-0.5 block text-[11px] leading-5 text-ink-mute">
              定时唤醒无事可做时，允许它什么都不发。
            </span>
          </span>
        </label>
      </div>
    </Modal>
  );
};
