import { settingsApi } from "@/features/settings/api";
import type { SearchCapability } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Globe } from "lucide-react";
import { useState } from "react";

import { useToast } from "@/components/toast";

import { Switch } from "@/components/ui/switch";

import { ApiKeyField, ConnectionActions, KeyStatus } from "../ConnectionFields";

import { safeFailure } from "../safeFailure";
import { settingsKeys } from "../sections";
import { Card } from "../SettingsUi";
export function SearchCard({ config }: { config: SearchCapability }) {
  const { toast } = useToast();
  const client = useQueryClient();
  const [draft, setDraft] = useState<{ enabled?: boolean; api_key?: string }>({});
  const [revision, setRevision] = useState(0);
  const change = (next: typeof draft) => {
    setDraft(next);
    setRevision((value) => value + 1);
  };
  const enabled = draft.enabled ?? config.enabled;
  const dirty = enabled !== config.enabled || draft.api_key !== undefined;
  const valid =
    (!draft.api_key || Boolean(draft.api_key.trim())) &&
    (!enabled || !config.error || draft.api_key !== undefined);

  const save = useMutation({
    mutationFn: () => settingsApi.updateSearchCapability(draft),
    onSuccess: () => {
      change({});
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast("已保存", "success");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5">
        <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
          <Globe size={17} />
          网页搜索
        </h2>
        <div className="ml-auto flex items-center gap-2">
          <KeyStatus config={config} enabled={enabled} />
          <Switch
            aria-label="启用网页搜索"
            checked={enabled}
            disabled={save.isPending}
            onCheckedChange={(next) => change({ ...draft, enabled: next })}
          />
        </div>
      </div>
      {(enabled || dirty || config.error) && (
        <fieldset
          className="min-w-0 divide-y divide-border"
          disabled={save.isPending}
          inert={save.isPending}
        >
          <ApiKeyField
            label="网页搜索"
            config={config}
            value={draft.api_key}
            onChange={(api_key) => change({ ...draft, api_key })}
          />
          <ConnectionActions
            key={revision}
            label="网页搜索"
            valid={valid}
            dirty={dirty}
            pending={save.isPending}
            onSave={() => save.mutate()}
            onTest={
              enabled
                ? () => settingsApi.testCapability({ capability: "search", ...draft })
                : undefined
            }
          />
        </fieldset>
      )}
    </Card>
  );
}
