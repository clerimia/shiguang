import { settingsApi } from "@/features/settings/api";
import type { FeishuConfig, FeishuConfigUpdate } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Copy, MessageSquare } from "lucide-react";
import { useState } from "react";

import { useToast } from "@/components/toast";

import { Button } from "@/components/ui/button";

import { Input } from "@/components/ui/input";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";

import { Switch } from "@/components/ui/switch";

import { ConnectionActions, KeyStatus } from "../ConnectionFields";

import { safeFailure } from "../safeFailure";
import { settingsKeys } from "../sections";
import { Card, FormRow } from "../SettingsUi";
export function FeishuCard({ config }: { config: FeishuConfig }) {
  const { toast } = useToast();
  const client = useQueryClient();
  const [draft, setDraft] = useState<FeishuConfigUpdate>({});
  const [revision, setRevision] = useState(0);
  const change = (next: FeishuConfigUpdate) => {
    setDraft(next);
    setRevision((v) => v + 1);
  };
  const enabled = draft.enabled ?? config.enabled;
  const appId = draft.app_id ?? config.app_id;
  const allowedOpenId = draft.allowed_open_id ?? config.allowed_open_id;
  const dirty =
    enabled !== config.enabled ||
    appId !== config.app_id ||
    allowedOpenId !== config.allowed_open_id ||
    draft.app_secret !== undefined ||
    draft.verification_token !== undefined ||
    draft.encrypt_key !== undefined;
  const valid = !enabled || Boolean(appId.trim());
  const webhookUrl = `${window.location.origin}${config.webhook_path}`;

  const save = useMutation({
    mutationFn: () => settingsApi.updateFeishuCapability(draft),
    onSuccess: () => {
      change({});
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast("已保存", "success");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  const copyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      toast("已复制 Webhook 地址", "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5">
        <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
          <MessageSquare size={17} />
          飞书个人私聊
        </h2>
        <div className="ml-auto flex items-center gap-2">
          <KeyStatus
            config={{
              source: config.source,
              masked_key: config.masked_app_secret,
              error: config.error,
            }}
            enabled={enabled}
          />
          <Switch
            aria-label="启用飞书个人私聊"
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
          <FormRow label="App ID">
            <Input
              aria-label="飞书 App ID"
              className="font-mono text-[13px]"
              value={appId}
              placeholder="cli_..."
              onChange={(e) => change({ ...draft, app_id: e.target.value })}
            />
          </FormRow>
          <FormRow label="App Secret">
            <PasswordInput
              autoComplete="off"
              value={draft.app_secret ?? ""}
              onValueChange={(next) => change({ ...draft, app_secret: next || undefined })}
              className="font-mono text-[13px]"
            >
              <PasswordInputControl
                aria-label="飞书 App Secret"
                placeholder={config.masked_app_secret ?? "输入 App Secret"}
              />
              <PasswordInputToggle aria-label="显示或隐藏飞书 App Secret" />
            </PasswordInput>
          </FormRow>
          <FormRow label="允许 Open ID">
            <Input
              aria-label="飞书允许 Open ID"
              className="font-mono text-[13px]"
              value={allowedOpenId}
              placeholder="ou_..."
              onChange={(e) => change({ ...draft, allowed_open_id: e.target.value })}
            />
          </FormRow>
          <FormRow label="Verification">
            <PasswordInput
              autoComplete="off"
              value={draft.verification_token ?? ""}
              onValueChange={(next) => change({ ...draft, verification_token: next || undefined })}
              className="font-mono text-[13px]"
            >
              <PasswordInputControl
                aria-label="飞书 Verification Token"
                placeholder={config.masked_verification_token ?? "可选"}
              />
              <PasswordInputToggle aria-label="显示或隐藏 Verification Token" />
            </PasswordInput>
          </FormRow>
          <FormRow label="Encrypt Key">
            <PasswordInput
              autoComplete="off"
              value={draft.encrypt_key ?? ""}
              onValueChange={(next) => change({ ...draft, encrypt_key: next || undefined })}
              className="font-mono text-[13px]"
            >
              <PasswordInputControl
                aria-label="飞书 Encrypt Key"
                placeholder={config.masked_encrypt_key ?? "可选"}
              />
              <PasswordInputToggle aria-label="显示或隐藏 Encrypt Key" />
            </PasswordInput>
          </FormRow>
          <FormRow label="Webhook">
            <div className="flex min-w-0 items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-lg bg-muted px-2.5 py-1.5 font-mono text-[12px] text-muted-foreground">
                {webhookUrl}
              </code>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="复制 Webhook"
                onClick={() => void copyWebhook()}
              >
                <Copy size={13} />
              </Button>
            </div>
          </FormRow>
          <ConnectionActions
            key={revision}
            label="飞书"
            valid={valid}
            dirty={dirty}
            pending={save.isPending}
            onSave={() => save.mutate()}
            onTest={
              enabled
                ? () => settingsApi.testCapability({ capability: "feishu", ...draft })
                : undefined
            }
          />
        </fieldset>
      )}
    </Card>
  );
}
