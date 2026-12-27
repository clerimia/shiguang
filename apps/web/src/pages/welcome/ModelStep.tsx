import {
  modelConfigUpdateSchema,
  type DiscoveredModel,
  type ModelConfig,
  type ModelConfigUpdate,
  type ModelProvider,
  type ModelUnavailableReason,
} from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { api, ApiRequestError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ApiKeyField, KeyStatus } from "../settings/ConnectionFields";
import { ModelComboInput } from "../settings/ModelSettings";
import { formatRetryAfter, MODEL_AVAILABILITY_META, MODEL_REASON_META } from "./model-status";
import { safeFailure } from "../settings/safeFailure";
import { settingsKeys } from "../settings/sections";
import { FormRow, Retry, Status } from "../settings/SettingsUi";

const REAL_PROVIDERS: Array<{ value: ModelProvider; label: string }> = [
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "openai_compatible", label: "兼容端点" },
];

const MOCK_PROVIDER_OPTION: { value: ModelProvider; label: string } = {
  value: "mock",
  label: "Mock",
};

const EXAMPLES = {
  anthropic: ["https://api.anthropic.com", "claude-sonnet-4-6"],
  openai: ["https://api.openai.com/v1", "gpt-4o"],
  openai_compatible: ["https://example.com/v1", "qwen-plus"],
} as const;

export function ModelStep({ onReady }: { onReady: () => void }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: settingsKeys.model,
    queryFn: api.modelConfig,
    retry: false,
  });
  const decryptFailed =
    query.error instanceof ApiRequestError && query.error.code === "SECRET_DECRYPT_FAILED";
  const config: ModelConfig | undefined = decryptFailed ? undefined : query.data;

  const [draft, setDraft] = useState<ModelConfigUpdate>({});
  const [discovered, setDiscovered] = useState<DiscoveredModel[]>([]);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error";
    text: string;
    detail?: string;
    retryAfter?: number;
  } | null>(null);

  const provider = draft.provider ?? config?.provider ?? "anthropic";
  const url = draft.base_url ?? config?.base_url ?? "";
  const model = draft.model ?? config?.model ?? "";
  const clear = draft.api_key === "";
  const providerOptions =
    config?.provider === "mock" ? [...REAL_PROVIDERS, MOCK_PROVIDER_OPTION] : REAL_PROVIDERS;

  const valid =
    modelConfigUpdateSchema.safeParse(draft).success &&
    (provider !== "openai_compatible" || Boolean(url.trim())) &&
    (Boolean(config) || draft.api_key !== undefined) &&
    (!draft.api_key || Boolean(draft.api_key.trim()));

  const dirty =
    draft.api_key !== undefined ||
    (config !== undefined &&
      (provider !== config.provider || url !== config.base_url || model !== config.model));

  const formatFailure = (reason?: ModelUnavailableReason, fallback?: unknown, retry?: number) => {
    const meta = reason ? MODEL_REASON_META[reason] : null;
    return {
      tone: "error" as const,
      text: meta?.label ?? safeFailure(fallback),
      detail: meta?.action,
      retryAfter: retry,
    };
  };

  const discover = useMutation({
    mutationFn: () =>
      api.discoverModels({
        provider,
        ...(url.trim() ? { base_url: url.trim() } : {}),
        ...(draft.api_key ? { api_key: draft.api_key } : {}),
      }),
    onSuccess: (res) => {
      if (!res.ok) {
        setDiscoverError(safeFailure(res.error));
        return;
      }
      setDiscoverError(null);
      setDiscovered(res.models);
    },
    onError: (err) => setDiscoverError(safeFailure(err)),
  });

  const testAndSave = useMutation({
    mutationFn: async () => {
      const payload: ModelConfigUpdate = {
        ...draft,
        ...(provider && provider !== config?.provider ? { provider } : {}),
        ...(url !== (config?.base_url ?? "") ? { base_url: url } : {}),
        ...(model !== (config?.model ?? "") ? { model } : {}),
      };
      const testRes = await api.testModel(payload);
      if (!testRes.ok) {
        return { ok: false as const, testRes };
      }
      let verifiedRes = testRes;
      if (dirty) {
        // Draft tests are never persisted server-side; save, then verify the saved config
        // so the server records verification for its fingerprint.
        await api.updateModelConfig(payload);
        verifiedRes = await api.testModel({});
        if (!verifiedRes.ok) {
          await client.invalidateQueries({ queryKey: settingsKeys.model });
          return { ok: false as const, testRes: verifiedRes };
        }
      }
      const updated = await api.modelConfig();
      return { ok: true as const, testRes: verifiedRes, updated };
    },
    onSuccess: (res) => {
      if (!res.ok) {
        setFeedback(formatFailure(res.testRes.reason, res.testRes.error, res.testRes.retry_after));
        return;
      }
      client.setQueryData(settingsKeys.model, res.updated);
      setDraft({});
      if (res.updated.availability === "ready") {
        setFeedback({ tone: "success", text: `已连通 · ${res.testRes.latency_ms}ms` });
        onReady();
      } else {
        setFeedback(formatFailure(res.updated.reason, undefined, res.updated.retry_after));
      }
    },
    onError: (err) => {
      if (err instanceof ApiRequestError) {
        setFeedback(
          formatFailure(err.reason as ModelUnavailableReason | undefined, err, err.retry_after),
        );
      } else {
        setFeedback(formatFailure(undefined, err));
      }
    },
  });

  if (query.isPending) {
    return (
      <div className="flex justify-center py-8">
        <Spinner className="text-muted-foreground/60" />
      </div>
    );
  }

  if (query.isError && !decryptFailed) {
    return (
      <div className="today-card mt-6">
        <Retry onRetry={() => void query.refetch()} />
      </div>
    );
  }

  const availMeta = config ? MODEL_AVAILABILITY_META[config.availability] : null;
  const reasonMeta = config?.reason ? MODEL_REASON_META[config.reason] : null;
  const retryText = formatRetryAfter(feedback?.retryAfter ?? config?.retry_after);

  return (
    <div className="today-card mt-6 divide-y divide-border overflow-hidden">
      {(config || decryptFailed) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
          {decryptFailed ? (
            <KeyStatus
              config={{ source: "ui", masked_key: null, error: "SECRET_DECRYPT_FAILED" }}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {availMeta && (
                <Status tone={availMeta.tone}>{reasonMeta?.label ?? availMeta.label}</Status>
              )}
              {reasonMeta && config?.availability !== "ready" && (
                <span className="text-muted-foreground">{reasonMeta.action}</span>
              )}
              {retryText && <span className="text-muted-foreground tabular-nums">{retryText}</span>}
            </div>
          )}
          {config && <KeyStatus config={config} />}
        </div>
      )}

      <FormRow label="提供商">
        <RadioChipGroup
          aria-label="提供商"
          value={provider}
          options={providerOptions}
          onChange={(next) => {
            if (!next || next === provider) return;
            setDiscovered([]);
            setDiscoverError(null);
            setFeedback(null);
            if (config && next === config.provider) setDraft({});
            else if (next === "mock") setDraft({ provider: next });
            else setDraft({ provider: next, base_url: "", model: "" });
          }}
        />
      </FormRow>

      {provider !== "mock" && (
        <>
          <FormRow label="Base URL">
            <Input
              name="welcome_model_base_url"
              autoComplete="off"
              aria-label="Base URL"
              type="url"
              className="font-mono text-[13px]"
              placeholder={EXAMPLES[provider][0]}
              value={url}
              onChange={(e) => {
                setFeedback(null);
                setDraft({
                  ...draft,
                  base_url: e.target.value,
                  api_key: clear ? undefined : draft.api_key,
                });
              }}
            />
          </FormRow>

          <ApiKeyField
            label="模型"
            config={config ?? { source: "ui", masked_key: null, error: "SECRET_DECRYPT_FAILED" }}
            value={draft.api_key}
            onChange={(api_key) => {
              setFeedback(null);
              setDraft(api_key === "" ? { api_key } : { ...draft, api_key });
            }}
          />

          <FormRow label="模型名">
            <div className="min-w-0 space-y-2">
              <div className="flex min-w-0 items-center gap-2">
                <ModelComboInput
                  ariaLabel="模型名"
                  placeholder={EXAMPLES[provider][1]}
                  models={discovered}
                  value={model}
                  onChange={(nextModel) => {
                    setFeedback(null);
                    setDraft({
                      ...draft,
                      model: nextModel,
                      api_key: clear ? undefined : draft.api_key,
                    });
                  }}
                />
                <Button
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
                  拉取
                </Button>
              </div>
              {discoverError && <Status tone="error">{discoverError}</Status>}
            </div>
          </FormRow>
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div role="status" aria-live="polite" className="min-w-0 flex-1 text-xs">
          {feedback && (
            <div className="flex flex-wrap items-center gap-2">
              <Status tone={feedback.tone}>{feedback.text}</Status>
              {feedback.detail && <span className="text-muted-foreground">{feedback.detail}</span>}
            </div>
          )}
        </div>
        <Button
          variant="brand"
          size="sm"
          disabled={!valid || clear || testAndSave.isPending}
          onClick={() => testAndSave.mutate()}
        >
          {testAndSave.isPending && <Spinner />}
          测试并保存
        </Button>
      </div>
    </div>
  );
}
