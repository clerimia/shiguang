import {
  modelConfigUpdateSchema,
  type CostTier,
  type ModelTier,
  type ModelConfig,
  type ModelConfigUpdate,
  type ModelProvider,
  type ProfileSettings,
} from "@shiguang/shared";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "@/components/ui/collapsible";
import { api, ApiRequestError } from "@/lib/api";
import { scopedKey, settingsKeys, useCare } from "@/lib/care";
import { Card, FormRow, LoadingRows, Retry, SectionTitle } from "./SettingsUi";
import { ApiKeyField, ConnectionActions, KeyStatus } from "./ConnectionFields";
import { safeFailure } from "./safeFailure";
import { UsageSettings } from "./UsageSettings";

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

const tierLabel = <T extends string>(
  value: T | null | undefined,
  options: Array<{ value: T; label: string }>,
): string => options.find((o) => o.value === value)?.label ?? "默认";

const providers: Array<{ value: ModelProvider; label: string }> = [
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "openai_compatible", label: "兼容端点" },
  { value: "mock", label: "Mock" },
];
const examples = {
  anthropic: ["https://api.anthropic.com", "claude-sonnet-4-20250514"],
  openai: ["https://api.openai.com/v1", "gpt-4o"],
  openai_compatible: ["https://example.com/v1", "qwen-plus"],
} as const;

function ModelForm({ config }: { config?: ModelConfig }) {
  const { viewMemberId } = useCare();
  const client = useQueryClient();
  const { toast } = useToast();
  const profileKey = scopedKey("profile", viewMemberId);
  const profile = useQuery({
    queryKey: profileKey,
    queryFn: api.profileSettings,
    enabled: Boolean(config),
  });
  const [tiers, setTiers] = useState<Partial<ProfileSettings>>({});
  const modelTier =
    tiers.model_tier === undefined ? (profile.data?.model_tier ?? null) : tiers.model_tier;
  const costTier =
    tiers.cost_tier === undefined ? (profile.data?.cost_tier ?? null) : tiers.cost_tier;
  const tiersChanged =
    profile.data && (modelTier !== profile.data.model_tier || costTier !== profile.data.cost_tier);
  const [draft, setDraft] = useState<ModelConfigUpdate>({});
  const [revision, setRevision] = useState(0);
  function change(next: ModelConfigUpdate) {
    setDraft(next);
    setRevision((value) => value + 1);
  }
  const provider = draft.provider ?? config?.provider;
  const url = draft.base_url ?? config?.base_url ?? "";
  const model = draft.model ?? config?.model ?? "";
  const clear = draft.api_key === "";
  const valid =
    modelConfigUpdateSchema.safeParse(draft).success &&
    (provider !== "openai_compatible" || !!url.trim()) &&
    (!!config || draft.api_key !== undefined) &&
    (!draft.api_key || !!draft.api_key.trim());
  const changed =
    draft.api_key !== undefined ||
    provider !== config?.provider ||
    url !== config?.base_url ||
    model !== config?.model;
  const save = useMutation({
    mutationFn: async () => {
      if (changed) {
        const updated = await api.updateModelConfig(draft);
        client.setQueryData(settingsKeys.model, updated);
        change({});
        void client.invalidateQueries({ queryKey: settingsKeys.usage(viewMemberId) });
      }
      if (tiersChanged) {
        const updated = await api.updateProfileSettings({
          model_tier: modelTier,
          cost_tier: costTier,
        });
        client.setQueryData(profileKey, updated);
        setTiers({});
      }
    },
    onSuccess: () => toast("已保存", "success"),
    onError: (error) => toast(safeFailure(error), "error"),
  });
  return (
    <fieldset
      className="min-w-0 divide-y divide-border"
      disabled={save.isPending}
      inert={save.isPending}
    >
      {config && (
        <FormRow label="提供商">
          <RadioChipGroup
            aria-label="提供商"
            value={provider ?? null}
            options={providers}
            onChange={(next) => {
              if (!next || next === provider) return;
              if (next === config.provider) change({});
              else if (next === "mock") change({ provider: next });
              else change({ provider: next, base_url: "", model: "" });
            }}
          />
        </FormRow>
      )}
      {provider && provider !== "mock" && (
        <>
          <FormRow label="Base URL">
            <Input
              aria-label="Base URL"
              className="font-mono text-[13px]"
              type="url"
              placeholder={examples[provider][0]}
              value={url}
              aria-invalid={
                (provider === "openai_compatible" && !url.trim()) ||
                !modelConfigUpdateSchema.safeParse({ base_url: url }).success
              }
              onChange={(e) =>
                change({
                  ...draft,
                  base_url: e.target.value,
                  api_key: clear ? undefined : draft.api_key,
                })
              }
            />
          </FormRow>
          <FormRow label="模型名">
            <Input
              aria-label="模型名"
              className="font-mono text-[13px]"
              placeholder={examples[provider][1]}
              value={model}
              maxLength={256}
              onChange={(e) =>
                change({
                  ...draft,
                  model: e.target.value,
                  api_key: clear ? undefined : draft.api_key,
                })
              }
            />
          </FormRow>
        </>
      )}
      {provider !== "mock" && (
        <ApiKeyField
          label="模型"
          config={config ?? { source: "ui", masked_key: null, error: "SECRET_DECRYPT_FAILED" }}
          value={draft.api_key}
          onChange={(api_key) => change(api_key === "" ? { api_key } : { ...draft, api_key })}
        />
      )}
      {profile.data && (
        <Collapsible>
          <CollapsibleTrigger className="w-full justify-between px-4 py-3 text-[14px] text-heading">
            运行档位
            <span className="ml-auto text-xs text-muted-foreground">
              {tierLabel(modelTier, MODEL_TIERS)} · {tierLabel(costTier, COST_TIERS)}
            </span>
            <ChevronDown size={14} className="transition-transform group-data-[open]:rotate-180" />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <FormRow label="模型档">
              <RadioChipGroup
                aria-label="模型档"
                defaultLabel="默认"
                options={MODEL_TIERS}
                value={modelTier}
                onChange={(model_tier) => setTiers({ ...tiers, model_tier })}
              />
            </FormRow>
            <FormRow label="成本档">
              <RadioChipGroup
                aria-label="成本档"
                defaultLabel="默认"
                options={COST_TIERS}
                value={costTier}
                onChange={(cost_tier) => setTiers({ ...tiers, cost_tier })}
              />
            </FormRow>
          </CollapsiblePanel>
        </Collapsible>
      )}
      {profile.isError && <Retry onRetry={() => void profile.refetch()} />}
      <ConnectionActions
        key={revision}
        label="模型"
        valid={valid}
        dirty={changed || !!tiersChanged}
        pending={save.isPending}
        onSave={() => save.mutate()}
        onTest={provider !== "mock" && !clear ? () => api.testModel(draft) : undefined}
      />
    </fieldset>
  );
}

export function ModelSettings() {
  const { isCareView } = useCare();
  const query = useQuery({ queryKey: settingsKeys.model, queryFn: api.modelConfig, retry: false });
  const failed =
    query.error instanceof ApiRequestError && query.error.code === "SECRET_DECRYPT_FAILED";
  const config = failed ? undefined : query.data;
  return (
    <>
      <div>
        <SectionTitle title="模型配置">
          {failed ? (
            <KeyStatus
              config={{ source: "ui", masked_key: null, error: "SECRET_DECRYPT_FAILED" }}
            />
          ) : (
            config && <KeyStatus config={config} />
          )}
        </SectionTitle>
        <Card>
          {query.isPending ? (
            <LoadingRows />
          ) : query.isError && !failed ? (
            <Retry onRetry={() => void query.refetch()} />
          ) : isCareView ? (
            <FormRow label="提供商">
              <span className="truncate">
                {config
                  ? [providers.find((p) => p.value === config.provider)?.label, config.model]
                      .filter(Boolean)
                      .join(" · ")
                  : "—"}
              </span>
            </FormRow>
          ) : (
            <ModelForm config={config} />
          )}
        </Card>
      </div>
      <UsageSettings config={config} />
    </>
  );
}
