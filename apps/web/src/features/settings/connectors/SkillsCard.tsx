import { settingsApi } from "@/features/settings/api";
import type { SkillItem } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { useState } from "react";

import { useToast } from "@/components/toast";
import { Modal } from "@/components/ui";
import { Button } from "@/components/ui/button";

import { Switch } from "@/components/ui/switch";

import { safeFailure } from "../safeFailure";
import { settingsKeys } from "../sections";
import { Card } from "../SettingsUi";
export function SkillsCard({ skills }: { skills: SkillItem[] }) {
  const { toast } = useToast();
  const client = useQueryClient();
  const [selected, setSelected] = useState<SkillItem | null>(null);

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      settingsApi.updateSkill(id, { enabled }),
    onSuccess: () => client.invalidateQueries({ queryKey: settingsKeys.overview }),
    onError: (error) => toast(safeFailure(error), "error"),
  });

  return (
    <Card>
      <div className="flex items-center justify-between gap-2 px-4 py-3.5">
        <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
          <Sparkles size={17} />
          技能
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            {skills.length}
          </span>
        </h2>
      </div>
      {skills.length === 0 ? (
        <div className="px-4 py-6 text-center text-sm text-muted-foreground">暂无技能</div>
      ) : (
        skills.map((skill) => (
          <div key={skill.id} className="flex items-center gap-3 px-4 py-3">
            <button
              type="button"
              onClick={() => setSelected(skill)}
              className="min-w-0 flex-1 text-left"
            >
              <div className="truncate text-[14px] font-medium text-heading">{skill.name}</div>
              <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                {skill.description || skill.path}
              </div>
            </button>
            <Switch
              aria-label={`启用 ${skill.name}`}
              checked={skill.enabled}
              disabled={toggle.isPending}
              onCheckedChange={(enabled) => toggle.mutate({ id: skill.id, enabled })}
            />
          </div>
        ))
      )}

      <Modal
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={selected?.name}
        footer={
          <Button variant="ghost" onClick={() => setSelected(null)}>
            关闭
          </Button>
        }
      >
        {selected && (
          <div className="space-y-3 text-sm">
            <div className="font-mono text-xs text-muted-foreground">{selected.path}</div>
            {selected.description && <p className="text-foreground">{selected.description}</p>}
          </div>
        )}
      </Modal>
    </Card>
  );
}
