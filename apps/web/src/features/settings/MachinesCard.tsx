import { machinesApi } from "@/features/machines";
import { settingsApi } from "@/features/settings/api";
import type { MachineMaintenance, MachineNode, MachineView } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Laptop, Monitor, MoreHorizontal, Plus, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Field, Modal, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Status } from "@/components/ui/status";

import { useMachineTicketLauncher } from "./machine-onboarding-session";
import { resolveActiveView } from "@/lib/machine-view-session";
import { invalidateMachineQueries } from "@/lib/query-keys";
import { MachineViewDialog } from "@/components/MachineViewDialog";
import { MachineInstallationDialog } from "./MachineInstallationDialog";
import { safeFailure } from "./safeFailure";
import { SwitchRow } from "./SettingsUi";

const groups = [
  { role: "primary", title: "专属电脑", add: "添加专属电脑", icon: Monitor },
  { role: "server", title: "受管服务器", add: "添加服务器", icon: Server },
  { role: "companion", title: "我的设备", add: null, icon: Laptop },
] as const;
const statusLabels = { online: "在线", offline: "离线", connecting: "连接中", error: "异常" };
const statusTones = {
  online: "success",
  offline: "muted",
  connecting: "warning",
  error: "error",
} as const;

export function MachinesCard({ nodes }: { nodes: MachineNode[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const managed = nodes.find((node) => node.id === selected);
  const home = nodes.find((node) => node.role === "primary");
  const label = (node: MachineNode) =>
    nodes.some((other) => other.id !== node.id && other.name === node.name)
      ? `${node.name} (${node.id})`
      : node.name;

  // Mint a code only on an explicit click, never on mount or query invalidation.
  const installer = useMachineTicketLauncher();
  const target = installer.target;
  return (
    <div className="space-y-8 pt-4">
      {groups.map(({ role, title, add, icon: Icon }) => {
        const items = nodes.filter((node) => node.role === role);
        if (role === "companion" && !items.length) return null;
        return (
          <section key={role} aria-label={title}>
            <div className="mb-2 flex min-h-9 items-center justify-between gap-2">
              <h2 className="text-base font-medium text-heading">{title}</h2>
              {add && !(role === "primary" && home) && (
                <Button
                  variant="ghost"
                  className="gap-1 text-sm text-accent-foreground"
                  onClick={() => installer.launch({ role })}
                >
                  <Plus aria-hidden />
                  {add}
                </Button>
              )}
            </div>
            {items.map((node) => (
              <div
                key={node.id}
                className="group flex min-h-[54px] items-center gap-2 px-1 py-2 sm:gap-3"
              >
                <Icon aria-hidden size={21} strokeWidth={1.5} className="shrink-0" />
                <span className="min-w-0 flex-1 text-[15px] wrap-anywhere">{label(node)}</span>
                <Status tone={node.enabled ? statusTones[node.status] : "muted"}>
                  {node.enabled ? statusLabels[node.status] : "已禁用"}
                </Status>
                <Button
                  variant="ghost"
                  size="icon"
                  className="reveal"
                  aria-label={`管理 ${label(node)}`}
                  onClick={() => setSelected(node.id)}
                >
                  <MoreHorizontal />
                </Button>
              </div>
            ))}
          </section>
        );
      })}
      {managed && (
        <ManageMachine
          key={managed.id}
          node={managed}
          label={label(managed)}
          home={home && label(home)}
          onClose={() => setSelected(null)}
          onPair={() => {
            setSelected(null);
            installer.launch({ node: managed });
          }}
        />
      )}
      {target && (
        <MachineInstallationDialog
          title={
            "node" in target
              ? `重新配对 · ${label(target.node)}`
              : target.role === "primary"
                ? "添加专属电脑"
                : "添加服务器"
          }
          installation={installer.installation}
          error={installer.error}
          nodes={nodes}
          onRetry={installer.retry}
          onClose={installer.close}
        />
      )}
    </div>
  );
}

const actions = {
  primary: "设为专属电脑",
  server: "转为受管服务器",
  autonomous: "自动执行",
  confirm_high_risk: "开启高危操作确认",
  pair: "重新配对",
  disable: "禁用",
  enable: "启用",
  remove: "解绑",
};
type Action = keyof typeof actions;

function ManageMachine({
  node,
  label,
  home,
  onClose,
  onPair,
}: {
  node: MachineNode;
  label: string;
  home?: string;
  onClose: () => void;
  onPair: () => void;
}) {
  const [action, setAction] = useState<Action | "rename" | null>(null);
  const [name, setName] = useState(node.name);
  const [space, setSpace] = useState<MachineView["space"]>("1");
  const [view, setView] = useState<MachineView["kind"] | null>(null);
  const capabilities = new Set(node.enabled && node.status === "online" ? node.capabilities : []);
  const canRelease = capabilities.has("view.release");
  const client = useQueryClient();
  const { toast } = useToast();
  const release = useMutation({
    mutationFn: async () => {
      const result = await machinesApi.machineRelease(node.id);
      if (!result?.released) throw new Error();
    },
    onSuccess: () => toast(`${label} · 已交还控制权`),
    onError: (error) => toast(safeFailure(error), "error"),
  });
  const ping = useMutation({
    mutationFn: () => settingsApi.testCapability({ capability: "machine", node_id: node.id }),
    onSuccess: (result) => {
      const text = result.ok ? `已连通 · ${result.latency_ms}ms` : safeFailure(result.error);
      toast(`${label} · ${text}`, result.ok ? "success" : "error");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });
  const save = useMutation({
    mutationFn: async (choice: Exclude<Action, "pair"> | "rename") => {
      switch (choice) {
        case "rename":
          await machinesApi.patchMachine(node.id, { name: name.trim() });
          break;
        case "remove":
          await machinesApi.deleteMachine(node.id);
          break;
        case "primary":
        case "server":
          await machinesApi.patchMachine(node.id, { role: choice });
          break;
        case "autonomous":
        case "confirm_high_risk":
          await machinesApi.patchMachine(node.id, { trust_mode: choice });
          break;
        case "disable":
        case "enable":
          await machinesApi.patchMachine(node.id, { enabled: choice === "enable" });
      }
    },
    onSuccess: () => {
      onClose();
      void invalidateMachineQueries(client);
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });
  const browserView = capabilities.has("browser.view");
  const desktopView = capabilities.has("desktop.open");
  const activeView = resolveActiveView(view, { browserView, desktopView });
  useEffect(() => {
    if (view && !activeView) setView(null);
  }, [view, activeView]);

  if (action === "rename") {
    const canSave = name.trim() !== "" && name.trim() !== node.name && !save.isPending;
    return (
      <Modal open size="sm" title="重命名设备" onClose={() => !save.isPending && setAction(null)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) save.mutate("rename");
          }}
        >
          <Field label="设备名称">
            <Input
              aria-label="设备名称"
              required
              maxLength={64}
              value={name}
              readOnly={save.isPending}
              onValueChange={setName}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={save.isPending} onClick={() => setAction(null)}>
              取消
            </Button>
            <Button type="submit" disabled={!canSave}>
              {save.isPending && <Spinner />}保存
            </Button>
          </div>
        </form>
      </Modal>
    );
  }
  let confirmation = null;
  if (action) {
    const description = {
      primary: `${home ? `「${home}」将转为受管服务器，恢复高危操作确认。` : ""}新专属电脑默认自动执行。文件和浏览器资料不迁移，系统账号不变。`,
      server: "恢复高危操作确认，停止作为默认工作区。文件和系统账号不变。",
      autonomous: "高危操作将不再请求确认。",
      confirm_high_risk: undefined,
      pair: "旧配对码立即失效。新配对码兑换后，原连接令牌失效。",
      disable: "当前连接将断开。",
      enable: undefined,
      remove: "连接和凭据将失效，设备文件和交付历史会保留。",
    }[action];
    confirmation = (
      <ConfirmDialog
        open
        title={`「${label}」${actions[action]}？`}
        description={description}
        confirmLabel={actions[action]}
        variant={
          action === "enable" || action === "confirm_high_risk" || action === "pair"
            ? "brand"
            : "destructive"
        }
        pending={save.isPending}
        onClose={() => setAction(null)}
        onConfirm={() => (action === "pair" ? onPair() : save.mutate(action))}
      />
    );
  }
  const roleAction =
    node.role === "companion" ? null : node.role === "primary" ? "server" : "primary";
  if (activeView) {
    return (
      <MachineViewDialog
        id={node.id}
        label={label}
        kind={activeView}
        space={activeView === "browser" ? space : "1"}
        onClose={() => setView(null)}
        onRelease={
          canRelease
            ? () => {
                setView(null);
                release.mutate();
              }
            : undefined
        }
      />
    );
  }
  return (
    <Modal open title={label} onClose={onClose}>
      <div className="-mx-4">
        <SwitchRow
          label="高危操作确认"
          checked={node.trust_mode === "confirm_high_risk"}
          disabled={!node.enabled}
          onChange={(checked) => setAction(checked ? "confirm_high_risk" : "autonomous")}
        />
      </div>
      {(browserView || capabilities.has("browser")) && (
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-2">
          浏览器空间
          <SegmentedControl<MachineView["space"]>
            aria-label="浏览器空间"
            value={space}
            onValueChange={(next) => next && setSpace(next)}
          >
            <SegmentedControlItem value="1">持久</SegmentedControlItem>
            <SegmentedControlItem value="2">临时</SegmentedControlItem>
          </SegmentedControl>
        </div>
      )}
      {capabilities.has("browser") && <BrowserActions key={space} id={node.id} space={space} />}
      <div className="flex flex-wrap items-center gap-2 py-2">
        {browserView && (
          <Button
            variant="secondary"
            disabled={release.isPending}
            onClick={() => setView("browser")}
          >
            浏览器画面
          </Button>
        )}
        {desktopView && (
          <Button
            variant="secondary"
            disabled={release.isPending}
            onClick={() => setView("desktop")}
          >
            远程桌面
          </Button>
        )}
        {canRelease && (
          <Button variant="ghost" disabled={release.isPending} onClick={() => release.mutate()}>
            {release.isPending && <Spinner />}交还控制权
          </Button>
        )}
        {capabilities.has("stat") && (
          <Button variant="ghost" disabled={ping.isPending} onClick={() => ping.mutate()}>
            {ping.isPending && <Spinner />}测试连接
          </Button>
        )}
        <Button
          variant="ghost"
          onClick={() => {
            setName(node.name);
            setAction("rename");
          }}
        >
          重命名
        </Button>
      </div>
      <Collapsible className="pt-2">
        <CollapsibleTrigger>
          <ChevronRight aria-hidden size={15} className="group-data-[open]:rotate-90" />
          高级选项
        </CollapsibleTrigger>
        <CollapsiblePanel className="pt-2">
          {node.role !== "companion" && capabilities.has("maintenance") && (
            <Maintenance node={node} label={label} onClose={onClose} />
          )}
          <div className="flex flex-wrap items-center gap-2">
            {node.enabled && roleAction && (
              <Button variant="ghost" onClick={() => setAction(roleAction)}>
                {actions[roleAction]}
              </Button>
            )}
            {node.enabled && (
              <Button variant="ghost" onClick={() => setAction("pair")}>
                重新配对
              </Button>
            )}
            <Button variant="ghost" onClick={() => setAction(node.enabled ? "disable" : "enable")}>
              {node.enabled ? "禁用" : "启用"}
            </Button>
            <Button
              variant="ghost"
              className="text-destructive"
              onClick={() => setAction("remove")}
            >
              解绑
            </Button>
          </div>
        </CollapsiblePanel>
      </Collapsible>
      {confirmation}
    </Modal>
  );
}

function Maintenance({
  node,
  label,
  onClose,
}: {
  node: MachineNode;
  label: string;
  onClose: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const client = useQueryClient();
  const { toast } = useToast();
  const maintenance = useMutation({
    mutationFn: async (body: MachineMaintenance) => {
      const result = await machinesApi.machineMaintenance(node.id, body);
      if (result?.accepted !== true) throw new Error();
    },
    onSuccess: (_, { action }) => {
      const operation = {
        update: "更新",
        uninstall: "卸载",
        enable_updates: "开启自动更新",
        disable_updates: "关闭自动更新",
      }[action];
      toast(`${label} · ${operation}请求已受理`);
      if (action === "uninstall") onClose();
      return invalidateMachineQueries(client);
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });
  return (
    <>
      <div className="-mx-4">
        <SwitchRow
          label="自动更新"
          checked={node.auto_update ?? true}
          disabled={maintenance.isPending}
          onChange={(checked) =>
            maintenance.mutate({ action: checked ? "enable_updates" : "disable_updates" })
          }
        />
      </div>
      <div className="flex flex-wrap gap-2 pb-2">
        <Button
          variant="secondary"
          disabled={maintenance.isPending}
          onClick={() => maintenance.mutate({ action: "update" })}
        >
          立即更新
        </Button>
        <Button
          variant="ghost"
          className="text-destructive"
          disabled={maintenance.isPending}
          onClick={() => setConfirm(true)}
        >
          卸载
        </Button>
      </div>
      {confirm && (
        <ConfirmDialog
          open
          title={`卸载「${label}」上的拾光服务并解绑？`}
          description="工作区将保留。"
          confirmLabel="确认卸载"
          pending={maintenance.isPending}
          onClose={() => setConfirm(false)}
          onConfirm={() => maintenance.mutate({ action: "uninstall", confirm: node.id })}
        />
      )}
    </>
  );
}

function BrowserActions({ id, space }: { id: string; space: MachineView["space"] }) {
  const [url, setUrl] = useState("");
  const browser = useMutation({
    gcTime: 0,
    mutationFn: (action: "open" | "navigate" | "snapshot") =>
      machinesApi.machineBrowser(id, {
        action,
        spaceId: space === "2" ? 2 : 1,
        ...(action === "navigate" && { url: url.trim() }),
      }),
  });
  const valid = /^https?:\/\//i.test(url.trim()) && URL.canParse(url.trim());
  return (
    <Collapsible className="py-2">
      <CollapsibleTrigger>
        <ChevronRight aria-hidden size={15} className="group-data-[open]:rotate-90" />
        浏览器操作
      </CollapsibleTrigger>
      <CollapsiblePanel className="space-y-3 pt-3">
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={browser.isPending}
            onClick={() => browser.mutate("open")}
          >
            开启浏览器
          </Button>
          <Button
            variant="ghost"
            disabled={browser.isPending}
            onClick={() => browser.mutate("snapshot")}
          >
            查看快照
          </Button>
          {browser.isPending && <Spinner />}
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !browser.isPending) browser.mutate("navigate");
          }}
        >
          <Input
            type="url"
            aria-label="网页地址"
            placeholder="https://"
            required
            autoComplete="off"
            maxLength={4096}
            value={url}
            onValueChange={setUrl}
          />
          <Button type="submit" variant="secondary" disabled={!valid || browser.isPending}>
            导航
          </Button>
        </form>
        {browser.error && <Status tone="error">{safeFailure(browser.error)}</Status>}
        {browser.data?.text && (
          <pre
            data-agent-hidden
            className="max-h-48 overflow-y-auto text-[13px] wrap-anywhere whitespace-pre-wrap"
          >
            {browser.data.text}
          </pre>
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
}
