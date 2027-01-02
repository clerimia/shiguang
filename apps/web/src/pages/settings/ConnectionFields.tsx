import type { ConnectionTestResponse, ModelConfig } from "@shiguang/shared";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";
import { Status } from "@/components/ui/status";
import { Spinner } from "@/components/ui";
import { safeFailure } from "./safeFailure";
import { FormRow } from "./SettingsUi";

type KeyInfo = Pick<ModelConfig, "source" | "masked_key"> & { error?: "SECRET_DECRYPT_FAILED" };
export function KeyStatus({ config, enabled }: { config: KeyInfo; enabled?: boolean }) {
  if (config.error) return <Status tone="error">密钥失效，需重录</Status>;
  if (enabled === false && config.source !== "none") return <Status>未启用</Status>;
  if (config.source === "env") return <Status tone="info">环境变量</Status>;
  if (config.source === "ui")
    return <Status tone="success">{enabled ? "已启用" : "已覆盖"}</Status>;
  return <Status>未配置</Status>;
}

export function ApiKeyField({
  config,
  value,
  onChange,
  label,
}: {
  config: KeyInfo;
  value?: string;
  onChange: (key?: string) => void;
  label: string;
}) {
  const clearing = value === "";
  const placeholder = clearing
    ? "保存后清除"
    : config.source === "env"
      ? "由环境变量提供"
      : (config.masked_key ?? "输入 API Key");
  return (
    <FormRow label="API Key">
      <div className="flex min-w-0 items-center gap-2">
        <PasswordInput
          autoComplete="off"
          key={config.masked_key}
          value={value ?? ""}
          onValueChange={(next) => onChange(next || undefined)}
          className="font-mono text-[13px]"
        >
          <PasswordInputControl
            aria-label={label + " API Key"}
            spellCheck={false}
            aria-invalid={Boolean(config.error && value === undefined)}
            placeholder={placeholder}
          />
          <PasswordInputToggle aria-label={"显示或隐藏" + label + "密钥"} />
        </PasswordInput>
        {config.source === "ui" && (
          <Button variant="ghost" size="xs" onClick={() => onChange(clearing ? undefined : "")}>
            {clearing ? "撤销" : "清除"}
          </Button>
        )}
      </div>
    </FormRow>
  );
}

export function ConnectionActions({
  label,
  valid,
  dirty,
  pending,
  onSave,
  onTest,
}: {
  label: string;
  valid: boolean;
  dirty: boolean;
  pending: boolean;
  onSave: () => void;
  onTest?: () => Promise<ConnectionTestResponse>;
}) {
  const test = useMutation({ mutationFn: async () => onTest!() });
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      {onTest && (
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            aria-label={label + "测试连接"}
            variant="secondary"
            size="sm"
            disabled={!valid || pending || test.isPending}
            onClick={() => test.mutate()}
          >
            测试连接
          </Button>
          <div aria-live="polite" className="flex items-center gap-1 text-xs text-muted-foreground">
            {test.isPending ? (
              <>
                <Spinner className="size-3.5" />
                测试中…
              </>
            ) : test.data?.ok ? (
              <Status tone="success">已连通 · {test.data.latency_ms}ms</Status>
            ) : test.isError || test.data ? (
              <Status tone="error">{safeFailure(test.error ?? test.data?.error)}</Status>
            ) : null}
          </div>
        </div>
      )}
      <Button
        aria-label={"保存" + label}
        className="ml-auto"
        variant="brand"
        size="sm"
        disabled={!dirty || !valid || pending || test.isPending}
        onClick={onSave}
      >
        {pending && <Spinner />}保存
      </Button>
    </div>
  );
}
