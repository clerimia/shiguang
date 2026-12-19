import type { Bootstrap } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { api } from "../lib/api";
import { scopedKey } from "../lib/care";
import { useShellActions } from "../lib/shell-actions";
import { useToast } from "./toast";
import { Field, Modal, Spinner } from "./ui";

export const CompanionDialog = ({
  bootstrap,
  onClose,
}: {
  bootstrap: Bootstrap;
  onClose: () => void;
}) => {
  const { me, companion } = bootstrap;
  const [step, setStep] = useState(1);
  const [user, setUser] = useState(me.display_name);
  const [name, setName] = useState(companion.name.trim() || "拾光");
  const [focus, setFocus] = useState("");
  const [time, setTime] = useState(companion.briefing_time);
  const [quiet, setQuiet] = useState(companion.quiet_mode);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const shell = useShellActions();
  const { toast } = useToast();
  const complete = useMutation({
    mutationFn: (skipPreferences: boolean) =>
      api.completeOnboarding({
        user_display_name: user.trim(),
        companion_name: name.trim(),
        ...(focus.trim() ? { focus_areas: [focus.trim()] } : {}),
        ...(skipPreferences ? {} : { briefing_time: time, quiet_mode: quiet }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] }),
        ...["chat", "memories", "memory", "briefings"].map((key) =>
          queryClient.invalidateQueries({ queryKey: scopedKey(key, me.id) }),
        ),
      ]);
      if (!shell?.isDesktop) navigate("/chat", { replace: true });
      onClose();
    },
    onError: (error) => toast(error.message, "error"),
  });
  const skip = () => {
    if (step === 2) {
      setFocus("");
      setStep(3);
    } else complete.mutate(true);
  };
  return (
    <Modal
      open
      size="sm"
      title={["初次见面", "最近在忙什么？", "每日简报"][step - 1]}
      onClose={() => {
        if (!complete.isPending) onClose();
      }}
      footer={
        <div className="flex w-full items-center gap-2">
          {step > 1 && (
            <Button variant="ghost" disabled={complete.isPending} onClick={() => setStep(step - 1)}>
              上一步
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            {step > 1 && (
              <Button variant="ghost" disabled={complete.isPending} onClick={skip}>
                跳过
              </Button>
            )}
            <Button
              variant="brand"
              disabled={complete.isPending || !user.trim() || !name.trim() || (step === 3 && !time)}
              onClick={() => (step === 3 ? complete.mutate(false) : setStep(step + 1))}
            >
              {complete.isPending && <Spinner />}
              {step === 3 ? "完成" : "下一步"}
            </Button>
          </div>
        </div>
      }
    >
      {step === 1 && (
        <>
          <Field label="怎么称呼你">
            <Input
              aria-label="怎么称呼你"
              maxLength={40}
              value={user}
              onChange={(event) => setUser(event.target.value)}
            />
          </Field>
          <Field label="给助手起个名字">
            <Input
              aria-label="给助手起个名字"
              maxLength={40}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        </>
      )}
      {step === 2 && (
        <Field label="希望我记住的事">
          <Input
            aria-label="希望我记住的事"
            maxLength={40}
            value={focus}
            onChange={(event) => setFocus(event.target.value)}
          />
        </Field>
      )}
      {step === 3 && (
        <>
          <Field label="简报时间">
            <Input
              aria-label="简报时间"
              type="time"
              value={time}
              onChange={(event) => setTime(event.target.value)}
            />
          </Field>
          <label className="flex items-center justify-between py-2 text-sm">
            安静模式
            <Switch aria-label="安静模式" checked={quiet} onCheckedChange={setQuiet} />
          </label>
        </>
      )}
    </Modal>
  );
};
