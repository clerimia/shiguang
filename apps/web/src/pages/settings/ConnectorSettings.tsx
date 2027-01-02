import type {
  FeishuConfig,
  FeishuConfigUpdate,
  McpServer,
  McpTransport,
  SearchCapability,
  SkillItem,
} from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Copy,
  Globe,
  MessageSquare,
  MoreHorizontal,
  Plug,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Field, Modal, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Status } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { ApiKeyField, ConnectionActions, KeyStatus } from "./ConnectionFields";
import { MachinesCard } from "./MachinesCard";
import { safeFailure } from "./safeFailure";
import { settingsKeys } from "./sections";
import { Card, FormRow, LoadingRows, Retry } from "./SettingsUi";

function FeishuCard({ config }: { config: FeishuConfig }) {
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
    mutationFn: () => api.updateFeishuCapability(draft),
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
              enabled ? () => api.testCapability({ capability: "feishu", ...draft }) : undefined
            }
          />
        </fieldset>
      )}
    </Card>
  );
}

function McpCard({ servers }: { servers: McpServer[] }) {
  const { toast } = useToast();
  const client = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpServer | null>(null);

  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [transport, setTransport] = useState<McpTransport>("streamable_http");
  const [authHeader, setAuthHeader] = useState("");
  const [requireApproval, setRequireApproval] = useState(true);

  const openAdd = () => {
    setEditing(null);
    setName("");
    setUrl("");
    setTransport("streamable_http");
    setAuthHeader("");
    setRequireApproval(true);
    setModalOpen(true);
  };

  const openEdit = (server: McpServer) => {
    setEditing(server);
    setName(server.name);
    setUrl(server.url);
    setTransport(server.transport);
    setAuthHeader("");
    setRequireApproval(server.require_approval);
    setModalOpen(true);
  };

  const save = useMutation({
    mutationFn: () =>
      editing
        ? api.updateMcpServer(editing.id, {
            name: name.trim(),
            url: url.trim(),
            transport,
            require_approval: requireApproval,
            ...(authHeader.trim() ? { auth_header: authHeader.trim() } : {}),
          })
        : api.createMcpServer({
            name: name.trim(),
            url: url.trim(),
            transport,
            require_approval: requireApproval,
            enabled: true,
            allowed_tools: [],
            ...(authHeader.trim() ? { auth_header: authHeader.trim() } : {}),
          }),
    onSuccess: () => {
      setModalOpen(false);
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.updateMcpServer(id, { enabled }),
    onSuccess: () => client.invalidateQueries({ queryKey: settingsKeys.overview }),
    onError: (error) => toast(safeFailure(error), "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteMcpServer(id),
    onSuccess: () => {
      setDeleteTarget(null);
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast("已删除", "success");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  const testServer = useMutation({
    mutationFn: (serverId: string) =>
      api.testCapability({ capability: "mcp", server_id: serverId }),
    onSuccess: (res) => {
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast(
        res.ok ? `已连通 · ${res.latency_ms}ms` : safeFailure(res.error),
        res.ok ? "success" : "error",
      );
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  return (
    <Card>
      <div className="flex items-center justify-between gap-2 px-4 py-3.5">
        <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
          <Plug size={17} />
          MCP 服务
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            {servers.length}
          </span>
        </h2>
        <Button variant="ghost" size="sm" onClick={openAdd}>
          <Plus size={14} /> 添加
        </Button>
      </div>

      {servers.length === 0 ? (
        <div className="px-4 py-6 text-center text-sm text-muted-foreground">暂无 MCP 服务</div>
      ) : (
        servers.map((server) => (
          <div key={server.id} className="flex items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-[14px] font-medium text-heading">{server.name}</span>
                <Status
                  tone={
                    server.last_status === "ok"
                      ? "success"
                      : server.last_status === "error"
                        ? "error"
                        : "muted"
                  }
                >
                  {server.last_status === "ok"
                    ? `${server.tools_count} 工具`
                    : server.last_status === "error"
                      ? "异常"
                      : "未测试"}
                </Status>
              </div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-muted-foreground">
                {server.url}
              </div>
            </div>
            <Switch
              aria-label={`启用 ${server.name}`}
              checked={server.enabled}
              disabled={toggle.isPending}
              onCheckedChange={(enabled) => toggle.mutate({ id: server.id, enabled })}
            />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="ghost" size="icon-xs" aria-label={`${server.name} 操作`}>
                    <MoreHorizontal size={15} />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem value="edit" onSelect={() => openEdit(server)}>
                  编辑
                </DropdownMenuItem>
                <DropdownMenuItem value="test" onSelect={() => testServer.mutate(server.id)}>
                  测试连接
                </DropdownMenuItem>
                <DropdownMenuItem
                  value="delete"
                  variant="destructive"
                  onSelect={() => setDeleteTarget(server)}
                >
                  <Trash2 /> 删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ))
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? "编辑 MCP 服务" : "添加 MCP 服务"}
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!name.trim() || !url.trim() || save.isPending}
              onClick={() => save.mutate()}
            >
              {save.isPending ? <Spinner /> : null} 保存
            </Button>
          </>
        }
      >
        <Field label="名称">
          <Input
            value={name}
            maxLength={80}
            placeholder="例如：GitHub"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <div className="mb-4">
          <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
            传输协议
          </span>
          <Select<McpTransport>
            value={transport}
            onValueChange={(next) => {
              if (next) setTransport(next);
            }}
          >
            <SelectTrigger aria-label="传输协议" className="w-full rounded-xl">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="streamable_http">Streamable HTTP</SelectItem>
              <SelectItem value="sse">SSE</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Field label="URL">
          <Input
            className="font-mono text-[13px]"
            value={url}
            placeholder="https://..."
            onChange={(e) => setUrl(e.target.value)}
          />
        </Field>
        <Field label="Header / Token">
          <PasswordInput
            autoComplete="off"
            value={authHeader}
            onValueChange={setAuthHeader}
            className="font-mono text-[13px]"
          >
            <PasswordInputControl
              placeholder={editing?.masked_auth_header ?? "可选，如 Bearer xxx"}
            />
            <PasswordInputToggle aria-label="显示或隐藏认证头" />
          </PasswordInput>
        </Field>
        <label className="flex items-center justify-between py-2 text-[14px] text-heading">
          调用前需审批
          <Switch
            aria-label="调用前需审批"
            checked={requireApproval}
            onCheckedChange={setRequireApproval}
          />
        </label>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title={`删除「${deleteTarget?.name ?? ""}」？`}
        confirmLabel="删除"
        pending={remove.isPending}
        onConfirm={() => {
          if (deleteTarget) remove.mutate(deleteTarget.id);
        }}
      />
    </Card>
  );
}

function SkillsCard({ skills }: { skills: SkillItem[] }) {
  const { toast } = useToast();
  const client = useQueryClient();
  const [selected, setSelected] = useState<SkillItem | null>(null);

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.updateSkill(id, { enabled }),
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

function SearchCard({ config }: { config: SearchCapability }) {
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
    mutationFn: () => api.updateSearchCapability(draft),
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
              enabled ? () => api.testCapability({ capability: "search", ...draft }) : undefined
            }
          />
        </fieldset>
      )}
    </Card>
  );
}

type CapabilityTab = "devices" | "apps" | "skills" | "channels";

const CAPABILITY_TABS: Array<{ value: CapabilityTab; label: string }> = [
  { value: "devices", label: "设备" },
  { value: "apps", label: "应用与工具" },
  { value: "skills", label: "技能" },
  { value: "channels", label: "聊天工具" },
];

const resolveCapabilityTab = (raw: string | null | undefined): CapabilityTab | null => {
  switch (raw) {
    case "devices":
    case "machine":
      return "devices";
    case "apps":
    case "mcp":
    case "search":
      return "apps";
    case "skills":
      return "skills";
    case "channels":
    case "feishu":
    case "connectors":
      return "channels";
    default:
      return null;
  }
};

export function ConnectorSettings() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const anchor = (location.state as { anchor?: string | null } | null)?.anchor;
  const activeTab: CapabilityTab =
    resolveCapabilityTab(params.get("tab")) ?? resolveCapabilityTab(anchor) ?? "devices";
  const query = useQuery({ queryKey: settingsKeys.overview, queryFn: api.settingsOverview });
  const capabilities = query.data?.capabilities;

  const setTab = (next: CapabilityTab) => {
    const updated = new URLSearchParams(params);
    updated.set("tab", next);
    setParams(updated, { replace: true });
  };

  const machines = capabilities
    ? (capabilities.machines ?? (capabilities.machine ? [capabilities.machine] : []))
    : [];

  return (
    <div className="space-y-4">
      <SegmentedControl<CapabilityTab>
        aria-label="能力分组"
        value={activeTab}
        onValueChange={(next) => {
          if (next) setTab(next);
        }}
        className="w-full"
      >
        {CAPABILITY_TABS.map((item) => (
          <SegmentedControlItem key={item.value} value={item.value}>
            {item.label}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>

      {!capabilities ? (
        <Card>
          {query.isPending ? <LoadingRows /> : <Retry onRetry={() => void query.refetch()} />}
        </Card>
      ) : (
        <div className="space-y-4">
          {activeTab === "devices" && <MachinesCard nodes={machines} />}

          {activeTab === "apps" && (
            <>
              <McpCard servers={capabilities.mcp_servers} />
              <SearchCard config={capabilities.search} />
            </>
          )}

          {activeTab === "skills" && <SkillsCard skills={capabilities.skills} />}

          {activeTab === "channels" && <FeishuCard config={capabilities.feishu} />}
        </div>
      )}
    </div>
  );
}
