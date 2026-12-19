import { connectorTestSchema, type ConnectorsConfig, type ConnectorTest } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { BookMarked, Globe, Mail } from "lucide-react";
import { useState } from "react";
import { MemoryHistory, MemoryConflict } from "@/components/MemoryDialogs";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiRequestError } from "@/lib/api";
import { scopedKey, settingsKeys, useCare } from "@/lib/care";
import { timeAgo } from "@/lib/utils";
import { Card, FormRow, LoadingRows, Retry } from "./SettingsUi";
import { ApiKeyField, ConnectionActions, KeyStatus } from "./ConnectionFields";
import { safeFailure } from "./safeFailure";

const connectors = {
  email: { title: "邮件", name: "Resend", icon: Mail },
  search: { title: "网页搜索", name: "Tavily", icon: Globe },
};
function ConnectorCard({
  connector,
  settings,
}: {
  connector: keyof ConnectorsConfig;
  settings: ConnectorsConfig;
}) {
  const { isCareView } = useCare();
  const { toast } = useToast();
  const client = useQueryClient();
  const { title, name, icon: Icon } = connectors[connector];
  const config = settings[connector];
  const [draft, setDraft] = useState<{ enabled?: boolean; api_key?: string; from_email?: string }>(
    {},
  );
  const [revision, setRevision] = useState(0);
  function change(next: typeof draft) {
    setDraft(next);
    setRevision((value) => value + 1);
  }
  const enabled = draft.enabled ?? config.enabled;
  const from = draft.from_email ?? settings.email.from_email;
  const dirty =
    enabled !== config.enabled || draft.api_key !== undefined || from !== settings.email.from_email;
  const test: ConnectorTest = { connector, ...draft };
  const valid =
    connectorTestSchema.safeParse(test).success &&
    (!draft.api_key || !!draft.api_key.trim()) &&
    (!enabled ||
      ((!config.error || draft.api_key !== undefined) && (connector !== "email" || !!from.trim())));
  const save = useMutation({
    mutationFn: () => api.updateConnectorsConfig({ [connector]: draft }),
    onSuccess: (updated) => {
      client.setQueryData(settingsKeys.connectors, updated);
      change({});
      toast("已保存", "success");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5">
        <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
          <Icon size={17} />
          {title}
          <span className="text-xs font-normal text-muted-foreground">{name}</span>
        </h2>
        <div className="ml-auto flex items-center gap-2">
          <KeyStatus config={config} enabled={enabled} />
          {!isCareView && (
            <Switch
              aria-label={"启用" + title}
              checked={enabled}
              disabled={save.isPending}
              onCheckedChange={(next) => change({ ...draft, enabled: next })}
            />
          )}
        </div>
      </div>
      {!isCareView && (enabled || dirty || config.error) && (
        <fieldset
          className="min-w-0 divide-y divide-border"
          disabled={save.isPending}
          inert={save.isPending}
        >
          <ApiKeyField
            label={title}
            config={config}
            value={draft.api_key}
            onChange={(api_key) => change({ ...draft, api_key })}
          />
          {connector === "email" && (
            <FormRow label="发件地址">
              <Input
                aria-label="发件地址"
                type="email"
                value={from}
                aria-invalid={
                  !connectorTestSchema.safeParse({ connector, from_email: from }).success ||
                  !from.trim()
                }
                placeholder="hello@example.com"
                onChange={(e) => change({ ...draft, from_email: e.target.value })}
              />
            </FormRow>
          )}
          <ConnectionActions
            key={revision}
            label={title}
            valid={valid}
            dirty={dirty}
            pending={save.isPending}
            onSave={() => save.mutate()}
            onTest={enabled ? () => api.testConnector(test) : undefined}
          />
        </fieldset>
      )}
    </Card>
  );
}

const path = "instructions/instructions.md";

function Instructions() {
  const { isCareView, viewMemberId } = useCare();
  const { toast } = useToast();
  const client = useQueryClient();
  const queryKey = scopedKey("memory", viewMemberId, path);
  const query = useQuery({ queryKey, queryFn: () => api.memoryFile(path) });
  const file = query.data;
  const [draft, setDraft] = useState<{ content: string; version: number }>();
  const [conflict, setConflict] = useState(false);
  const save = useMutation({
    mutationFn: () => api.saveMemory(path, draft!.content, draft!.version),
    onSuccess: ({ file }) => {
      client.setQueryData(queryKey, file);
      setDraft(undefined);
      void client.invalidateQueries({ queryKey: scopedKey("memories", viewMemberId) });
      toast("已保存", "success");
    },
    onError: async (error) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        await query.refetch();
        setConflict(true);
        return;
      }
      toast("保存失败", "error");
    },
  });
  const canSave =
    !!file &&
    !!draft &&
    draft.content !== file.content_md &&
    !isCareView &&
    !save.isPending &&
    !conflict;
  useShortcut("mod+s", () => save.mutate(), {
    allowInInput: true,
    when: () => canSave && !document.querySelector('[role="dialog"]'),
    description: "保存行为准则",
  });
  if (!file)
    return (
      <Card>
        {query.isPending ? <LoadingRows /> : <Retry onRetry={() => void query.refetch()} />}
      </Card>
    );
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
          <BookMarked size={17} />
          行为准则
          <span className="text-[11px] font-normal text-muted-foreground tabular-nums">
            v{file.version} · {timeAgo(file.updated_at)}
          </span>
        </h2>
        <div className="ml-auto flex items-center gap-2">
          <MemoryHistory file={file} />
          {!isCareView && (
            <Button
              variant="brand"
              size="sm"
              aria-label="保存行为准则"
              disabled={!canSave}
              onClick={() => save.mutate()}
            >
              保存
            </Button>
          )}
        </div>
      </div>
      <div className="p-4">
        <Textarea
          readOnly={isCareView || save.isPending}
          aria-label="行为准则"
          placeholder="写下希望拾光长期遵守的偏好与边界"
          spellCheck={false}
          className="max-h-[420px] min-h-[220px] resize-y border-0 bg-muted/60 px-3.5 py-3 font-mono text-[13px] leading-6 shadow-none focus-visible:bg-white"
          value={draft?.content ?? file.content_md}

          onChange={(e) =>
            setDraft({ version: draft?.version ?? file.version, content: e.target.value })
          }
        />
      </div>
      <MemoryConflict
        open={conflict}
        onClose={() => setConflict(false)}
        onReload={() => setDraft(undefined)}
      />
    </Card>
  );
}

export function ConnectorSettings() {
  const query = useQuery({ queryKey: settingsKeys.connectors, queryFn: api.connectorsConfig });
  return (
    <>
      {query.data ? (
        <>
          <ConnectorCard connector="email" settings={query.data} />
          <ConnectorCard connector="search" settings={query.data} />
        </>
      ) : (
        <Card>
          {query.isPending ? <LoadingRows /> : <Retry onRetry={() => void query.refetch()} />}
        </Card>
      )}
      <Instructions />
    </>
  );
}
