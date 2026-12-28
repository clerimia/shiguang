import {
  modelConfigUpdateSchema,
  type DiscoveredModel,
  type ModelAvailability,
  type ModelCapabilities,
  type ModelConfig,
  type ModelConfigUpdate,
  type ModelProvider,
  type ModelTier,
  type ModelTierModels,
  type ModelUnavailableReason,
  type ThinkingLevel,
} from "@shiguang/shared";
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompleteTrigger,
} from "@ui-sdk/react/autocomplete";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { api, ApiRequestError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ApiKeyField, ConnectionActions, KeyStatus } from "./ConnectionFields";
import {
  formatRetryAfter,
  MODEL_AVAILABILITY_META,
  MODEL_REASON_META,
} from "../welcome/model-status";
import { safeFailure } from "./safeFailure";
import { settingsKeys } from "./sections";
import { Card, FormRow, LoadingRows, Retry, SectionTitle, Status } from "./SettingsUi";
import { UsageSettings } from "./UsageSettings";

const THINKING_ORDER: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "关",
  minimal: "极简",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
};

const FALLBACK_THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high"];

const SCENARIO_ROUTES: Array<{ value: ModelTier; label: string }> = [
  { value: "fast", label: "日常对话" },
  { value: "balanced", label: "后台任务" },
  { value: "deep", label: "夜间整理" },
];

const REAL_PROVIDERS: Array<{ value: ModelProvider; label: string }> = [
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "openai_compatible", label: "兼容端点" },
];

const MOCK_PROVIDER_OPTION: { value: ModelProvider; label: string } = {
  value: "mock",
  label: "Mock",
};

const examples = {
  anthropic: ["https://api.anthropic.com", "claude-sonnet-4-6"],
  openai: ["https://api.openai.com/v1", "gpt-4o"],
  openai_compatible: ["https://example.com/v1", "qwen-plus"],
} as const;

const isThinkingLevel = (value: string): value is ThinkingLevel =>
  THINKING_ORDER.includes(value as ThinkingLevel);

function resolveSupportedLevels(capabilities: ModelCapabilities | null): {
  supported: ThinkingLevel[];
  isFallback: boolean;
  unsupported: boolean;
} {
  if (!capabilities) {
    return { supported: FALLBACK_THINKING_LEVELS, isFallback: true, unsupported: false };
  }
  const normalized = capabilities.thinking_levels.filter(isThinkingLevel);
  const unique = THINKING_ORDER.filter((level) => normalized.includes(level));
  if (unique.length === 0 || (unique.length === 1 && unique[0] === "off")) {
    return { supported: [], isFallback: false, unsupported: true };
  }
  return { supported: unique, isFallback: false, unsupported: false };
}

function clampThinkingLevel(
  current: ThinkingLevel | null,
  capabilities: ModelCapabilities | null,
): ThinkingLevel | null {
  if (current === null) return null;
  const { supported, unsupported } = resolveSupportedLevels(capabilities);
  if (unsupported || supported.length === 0) return null;
  if (supported.includes(current)) return current;
  const currentRank = THINKING_ORDER.indexOf(current);
  let best = supported[0]!;
  let bestDist = Math.abs(THINKING_ORDER.indexOf(best) - currentRank);
  for (const level of supported) {
    const rank = THINKING_ORDER.indexOf(level);
    const dist = Math.abs(rank - currentRank);
    if (dist < bestDist || (dist === bestDist && rank < THINKING_ORDER.indexOf(best))) {
      best = level;
      bestDist = dist;
    }
  }
  return best;
}

const formatContextWindow = (tokens: number): string => {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
};

function CapabilityLine({
  capabilities,
  extra,
}: {
  capabilities: ModelCapabilities | null | undefined;
  extra?: string | null;
}) {
  if (!capabilities && !extra) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
      {capabilities && capabilities.context_window > 0 && (
        <span>上下文 {formatContextWindow(capabilities.context_window)}</span>
      )}
      {capabilities?.vision && <Status tone="info">视觉</Status>}
      {capabilities?.reasoning && <Status tone="info">推理</Status>}
      {extra && <span>{extra}</span>}
    </div>
  );
}

export function ModelComboInput({
  ariaLabel,
  placeholder,
  models,
  value,
  onChange,
}: {
  ariaLabel: string;
  placeholder: string;
  models: DiscoveredModel[];
  value: string;
  onChange: (next: string) => void;
}) {
  const [typing, setTyping] = useState(false);

  if (models.length === 0) {
    return (
      <Input
        aria-label={ariaLabel}
        className="min-w-0 flex-1 font-mono text-[13px]"
        placeholder={placeholder}
        maxLength={256}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  return (
    <Autocomplete
      value={value}
      openOnFocus
      filter={typing ? "contains" : false}
      onValueChange={(next, details) => {
        if (details.reason === "input-change") setTyping(true);
        else setTyping(false);
        onChange(next);
      }}
      onOpenChange={(open, details) => {
        if (!open || details.reason === "trigger-press") setTyping(false);
      }}
    >
      <div className="relative flex min-w-0 flex-1 items-center">
        <AutocompleteInput
          aria-label={ariaLabel}
          placeholder={placeholder}
          maxLength={256}
          className="flex h-9 w-full min-w-0 truncate rounded-xl border border-input bg-white/70 py-2 pr-8 pl-3 font-mono text-[13px] text-foreground transition-[color,box-shadow,background-color] outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:bg-white focus-visible:ring-[3px] focus-visible:ring-ring/15 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45"
        />
        <AutocompleteTrigger
          aria-label={`展开${ariaLabel}列表`}
          className="absolute right-1.5 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-secondary hover:text-heading focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDown size={14} aria-hidden="true" />
        </AutocompleteTrigger>
      </div>
      <AutocompleteContent
        sideOffset={6}
        className="pointer-events-auto z-30 max-h-[var(--available-height,280px)] min-w-[var(--anchor-width)] animate-fade overflow-y-auto rounded-xl border border-glass-border bg-popover p-1 text-foreground shadow-float backdrop-blur-md outline-none"
      >
        <AutocompleteList>
          {models.map((item) => (
            <AutocompleteItem
              key={item.id}
              value={item.id}
              className="flex min-h-8 cursor-default items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-[13px] outline-none select-none data-[highlighted]:bg-secondary"
            >
              <span className="min-w-0 flex-1 truncate font-mono">{item.id}</span>
            </AutocompleteItem>
          ))}
        </AutocompleteList>
      </AutocompleteContent>
    </Autocomplete>
  );
}

function RecoveryBanner({
  availability,
  reason,
  retryAfter,
  onFocusTarget,
}: {
  availability: ModelAvailability;
  reason?: ModelUnavailableReason;
  retryAfter?: number;
  onFocusTarget?: (target: "key" | "model" | "budget") => void;
}) {
  if (availability === "ready" && !reason) return null;
  const meta = reason ? MODEL_REASON_META[reason] : null;
  const retryText = formatRetryAfter(retryAfter);
  const availMeta = MODEL_AVAILABILITY_META[availability];
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Status tone={availMeta.tone}>{meta?.label ?? availMeta.label}</Status>
        {meta && <span className="text-muted-foreground">{meta.action}</span>}
        {retryText && <span className="text-muted-foreground tabular-nums">{retryText}</span>}
      </div>
      {meta?.focus &&
        onFocusTarget &&
        (() => {
          const focusTarget = meta.focus;
          return (
            <Button variant="secondary" size="xs" onClick={() => onFocusTarget(focusTarget)}>
              {focusTarget === "key" ? "去录入" : focusTarget === "model" ? "换模型" : "调上限"}
            </Button>
          );
        })()}
    </div>
  );
}

function EndpointCard({
  config,
  discovered,
  onDiscovered,
}: {
  config?: ModelConfig;
  discovered: DiscoveredModel[];
  onDiscovered: (models: DiscoveredModel[]) => void;
}) {
  const client = useQueryClient();
  const { toast } = useToast();
  const [draft, setDraft] = useState<ModelConfigUpdate>({});
  const [revision, setRevision] = useState(0);
  const [discoverSource, setDiscoverSource] = useState<"endpoint" | "catalog" | "mock" | null>(
    null,
  );
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [testFailure, setTestFailure] = useState<{
    reason?: ModelUnavailableReason;
    retry_after?: number;
  } | null>(null);

  function change(next: ModelConfigUpdate) {
    setDraft(next);
    setTestFailure(null);
    setRevision((value) => value + 1);
  }

  const provider = draft.provider ?? config?.provider;
  const url = draft.base_url ?? config?.base_url ?? "";
  const model = draft.model ?? config?.model ?? "";
  const clear = draft.api_key === "";

  const providerOptions =
    config?.provider === "mock" ? [...REAL_PROVIDERS, MOCK_PROVIDER_OPTION] : REAL_PROVIDERS;

  const matchedModel = discovered.find((item) => item.id === model);
  const shownCapabilities: ModelCapabilities | null = matchedModel
    ? matchedModel.capabilities
    : model === config?.model
      ? (config.active_capabilities ?? null)
      : null;
  const { supported: thinkingLevels, unsupported } = resolveSupportedLevels(shownCapabilities);

  const savedThinking: ThinkingLevel | null = config?.thinking_level ?? null;
  const rawThinking: ThinkingLevel | null =
    draft.thinking_level === undefined ? savedThinking : draft.thinking_level;
  const effectiveThinking = clampThinkingLevel(rawThinking, shownCapabilities);

  const valid =
    modelConfigUpdateSchema.safeParse(draft).success &&
    (provider !== "openai_compatible" || !!url.trim()) &&
    (!!config || draft.api_key !== undefined) &&
    (!draft.api_key || !!draft.api_key.trim());
  const changed =
    draft.api_key !== undefined ||
    provider !== config?.provider ||
    url !== config?.base_url ||
    model !== config?.model ||
    effectiveThinking !== savedThinking;

  const findCapabilitiesFor = (
    targetModel: string,
    modelsList: DiscoveredModel[],
  ): ModelCapabilities | null => {
    const match = modelsList.find((item) => item.id === targetModel);
    if (match) return match.capabilities;
    if (targetModel === config?.model) return config.active_capabilities ?? null;
    return null;
  };

  const focusTarget = (target: "key" | "model" | "budget") => {
    const selector =
      target === "key"
        ? 'input[aria-label="模型 API Key"]'
        : target === "model"
          ? 'input[aria-label="模型名"]'
          : 'input[aria-label="每日 Token 上限"]';
    const el = document.querySelector<HTMLInputElement>(selector);
    el?.focus();
    el?.scrollIntoView?.({ block: "center" });
  };

  const discover = useMutation({
    mutationFn: () =>
      api.discoverModels({
        ...(provider ? { provider } : {}),
        ...(url.trim() ? { base_url: url.trim() } : {}),
        ...(draft.api_key && draft.api_key !== "" ? { api_key: draft.api_key } : {}),
      }),
    onSuccess: (res) => {
      if (!res.ok) {
        setDiscoverError(safeFailure(res.error));
        return;
      }
      setDiscoverError(null);
      setDiscoverSource(res.source);
      onDiscovered(res.models);
      const nextCaps = findCapabilitiesFor(model, res.models);
      const clamped = clampThinkingLevel(rawThinking, nextCaps);
      if (clamped !== rawThinking) {
        change({ ...draft, thinking_level: clamped });
      }
      toast(`已拉取 ${res.models.length} 个模型`, "success");
    },
    onError: (error) => {
      setDiscoverError(safeFailure(error));
    },
  });

  const save = useMutation({
    mutationFn: async () => {
      const payload: ModelConfigUpdate = {
        ...draft,
        ...(effectiveThinking !== savedThinking ? { thinking_level: effectiveThinking } : {}),
      };
      const updated = await api.updateModelConfig(payload);
      client.setQueryData(settingsKeys.model, updated);
      change({});
      void client.invalidateQueries({ queryKey: settingsKeys.usage });
    },
    onSuccess: () => toast("已保存", "success"),
    onError: (error) => toast(safeFailure(error), "error"),
  });

  const discoverLabel =
    discoverSource && discovered.length > 0
      ? discoverSource === "endpoint"
        ? `${discovered.length} 个模型`
        : discoverSource === "catalog"
          ? `目录 ${discovered.length} 个`
          : "Mock"
      : null;

  const thinkingOptions = thinkingLevels.map((level) => ({
    value: level,
    label: THINKING_LABELS[level],
  }));

  const effectiveAvailability = testFailure ? "blocked" : (config?.availability ?? "unconfigured");
  const effectiveReason = testFailure?.reason ?? config?.reason;
  const effectiveRetryAfter = testFailure?.retry_after ?? config?.retry_after;

  return (
    <fieldset
      className="min-w-0 divide-y divide-border"
      disabled={save.isPending}
      inert={save.isPending}
    >
      {config && (effectiveAvailability !== "ready" || effectiveReason) && (
        <RecoveryBanner
          availability={effectiveAvailability}
          reason={effectiveReason}
          retryAfter={effectiveRetryAfter}
          onFocusTarget={focusTarget}
        />
      )}
      {config && (
        <FormRow label="提供商">
          <RadioChipGroup
            aria-label="提供商"
            value={provider ?? null}
            options={providerOptions}
            onChange={(next) => {
              if (!next || next === provider) return;
              onDiscovered([]);
              setDiscoverSource(null);
              setDiscoverError(null);
              if (next === config.provider) change({});
              else if (next === "mock") change({ provider: next });
              else change({ provider: next, base_url: "", model: "", thinking_level: null });
            }}
          />
        </FormRow>
      )}
      {provider && provider !== "mock" && (
        <>
          <FormRow label="Base URL">
            <Input
              name="model_base_url"
              autoComplete="off"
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
          <ApiKeyField
            label="模型"
            config={config ?? { source: "ui", masked_key: null, error: "SECRET_DECRYPT_FAILED" }}
            value={draft.api_key}
            onChange={(api_key) => change(api_key === "" ? { api_key } : { ...draft, api_key })}
          />
          <FormRow label="模型名">
            <div className="min-w-0 space-y-2">
              <div className="flex min-w-0 items-center gap-2">
                <ModelComboInput
                  ariaLabel="模型名"
                  placeholder={examples[provider][1]}
                  models={discovered}
                  value={model}
                  onChange={(nextModel) => {
                    const nextCaps = findCapabilitiesFor(nextModel, discovered);
                    const nextThinking = clampThinkingLevel(rawThinking, nextCaps);
                    change({
                      ...draft,
                      model: nextModel,
                      api_key: clear ? undefined : draft.api_key,
                      ...(nextThinking !== rawThinking ? { thinking_level: nextThinking } : {}),
                    });
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label="拉取模型"
                  className="shrink-0"
                  disabled={
                    discover.isPending || clear || (provider === "openai_compatible" && !url.trim())
                  }
                  onClick={() => discover.mutate()}
                >
                  <RefreshCw size={13} className={cn(discover.isPending && "animate-spin")} />
                  拉取模型
                </Button>
              </div>
              {discoverError && <Status tone="error">{discoverError}</Status>}
              <CapabilityLine capabilities={shownCapabilities} extra={discoverLabel} />
            </div>
          </FormRow>
          <FormRow label="思考强度">
            {unsupported ? (
              <Status tone="muted">当前模型不支持</Status>
            ) : (
              <RadioChipGroup
                aria-label="思考强度"
                defaultLabel="默认"
                options={thinkingOptions}
                value={effectiveThinking}
                onChange={(next) =>
                  change({
                    ...draft,
                    thinking_level: next,
                    api_key: clear ? undefined : draft.api_key,
                  })
                }
              />
            )}
          </FormRow>
        </>
      )}
      <ConnectionActions
        key={revision}
        label="模型"
        valid={valid}
        dirty={changed}
        pending={save.isPending}
        onSave={() => save.mutate()}
        onTest={
          provider !== "mock" && !clear
            ? async () => {
                const res = await api.testModel({
                  ...draft,
                  ...(effectiveThinking !== savedThinking
                    ? { thinking_level: effectiveThinking }
                    : {}),
                });
                if (res.ok) {
                  setTestFailure(null);
                  void client.invalidateQueries({ queryKey: settingsKeys.model });
                  void client.invalidateQueries({ queryKey: settingsKeys.usage });
                } else {
                  setTestFailure({
                    reason: res.reason,
                    retry_after: res.retry_after,
                  });
                }
                return res;
              }
            : undefined
        }
      />
    </fieldset>
  );
}

function AdvancedRoutingCard({
  config,
  discovered,
}: {
  config?: ModelConfig;
  discovered: DiscoveredModel[];
}) {
  const client = useQueryClient();
  const { toast } = useToast();
  const [tierDraft, setTierDraft] = useState<Partial<ModelTierModels>>({});

  const savedTierModels = config?.tier_models ?? { fast: "", balanced: "", deep: "" };
  const tierModels = {
    fast: tierDraft.fast ?? savedTierModels.fast,
    balanced: tierDraft.balanced ?? savedTierModels.balanced,
    deep: tierDraft.deep ?? savedTierModels.deep,
  };
  const dirty =
    tierModels.fast !== savedTierModels.fast ||
    tierModels.balanced !== savedTierModels.balanced ||
    tierModels.deep !== savedTierModels.deep;
  const overrideCount = SCENARIO_ROUTES.filter((item) =>
    Boolean(savedTierModels[item.value]),
  ).length;

  const save = useMutation({
    mutationFn: async () => {
      const updated = await api.updateModelConfig({
        tier_models: {
          fast: tierModels.fast.trim(),
          balanced: tierModels.balanced.trim(),
          deep: tierModels.deep.trim(),
        },
      });
      client.setQueryData(settingsKeys.model, updated);
      setTierDraft({});
    },
    onSuccess: () => toast("已保存", "success"),
    onError: (error) => toast(safeFailure(error), "error"),
  });

  if (!config || config.provider === "mock") return null;

  return (
    <Card>
      <Collapsible defaultOpen={false}>
        <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-[14px] font-medium text-heading">
          <span>高级路由</span>
          <span className="ml-auto flex items-center gap-2 text-xs font-normal text-muted-foreground tabular-nums">
            {overrideCount > 0 && <span>{overrideCount} 项已覆盖</span>}
            <ChevronDown
              size={15}
              aria-hidden="true"
              className="transition-transform duration-150 group-data-[open]:rotate-180"
            />
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <fieldset
            className="min-w-0 divide-y divide-border border-t border-border"
            disabled={save.isPending}
            inert={save.isPending}
          >
            {SCENARIO_ROUTES.map(({ value: tier, label }) => (
              <FormRow key={tier} label={label}>
                <div className="flex min-w-0 items-center">
                  <ModelComboInput
                    ariaLabel={`${label}模型`}
                    placeholder="跟随主模型"
                    models={discovered}
                    value={tierModels[tier]}
                    onChange={(next) => setTierDraft({ ...tierDraft, [tier]: next })}
                  />
                </div>
              </FormRow>
            ))}
            {dirty && (
              <div className="flex items-center justify-end px-4 py-3">
                <Button
                  aria-label="保存高级路由"
                  variant="brand"
                  size="sm"
                  disabled={save.isPending}
                  onClick={() => save.mutate()}
                >
                  {save.isPending && <Spinner />}保存
                </Button>
              </div>
            )}
          </fieldset>
        </CollapsiblePanel>
      </Collapsible>
    </Card>
  );
}

export function ModelSettings() {
  const query = useQuery({ queryKey: settingsKeys.model, queryFn: api.modelConfig, retry: false });
  const failed =
    query.error instanceof ApiRequestError && query.error.code === "SECRET_DECRYPT_FAILED";
  const config = failed ? undefined : query.data;
  const [discovered, setDiscovered] = useState<DiscoveredModel[]>([]);

  return (
    <>
      <div>
        <SectionTitle title="端点与密钥">
          {failed ? (
            <KeyStatus
              config={{ source: "ui", masked_key: null, error: "SECRET_DECRYPT_FAILED" }}
            />
          ) : (
            config && (
              <div className="flex items-center gap-3">
                <Status tone={MODEL_AVAILABILITY_META[config.availability].tone}>
                  {MODEL_AVAILABILITY_META[config.availability].label}
                </Status>
                <KeyStatus config={config} />
              </div>
            )
          )}
        </SectionTitle>
        <Card>
          {query.isPending ? (
            <LoadingRows />
          ) : query.isError && !failed ? (
            <Retry onRetry={() => void query.refetch()} />
          ) : (
            <EndpointCard config={config} discovered={discovered} onDiscovered={setDiscovered} />
          )}
        </Card>
      </div>
      <AdvancedRoutingCard config={config} discovered={discovered} />
      <UsageSettings config={config} />
    </>
  );
}
