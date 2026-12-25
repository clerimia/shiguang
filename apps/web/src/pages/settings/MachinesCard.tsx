import {
  defaultTrustModeForRole,
  type MachineNode,
  type MachinePairing,
  type MachineRole,
  type MachineTokenRotateResponse,
} from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Copy, Monitor, MoreHorizontal, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Field, Modal, Spinner } from "@/components/ui";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { api } from "@/lib/api";
import {
  buildInstallCommand,
  buildSshPushCommand,
  validateSshTarget,
  type DeviceOs,
} from "./machineCommands";
import { safeFailure } from "./safeFailure";
import { settingsKeys } from "./sections";
import { Card, Status } from "./SettingsUi";

const labels = {
  rename: "重命名",
  makePrimary: "设为 Home",
  makeCompanion: "转为个人电脑",
  trustAutonomous: "设为自动执行",
  trustConfirm: "设为高危需审批",
  pair: "重发配对码",
  rotate: "轮换令牌",
  disable: "停用",
  enable: "启用",
  remove: "移除设备",
};

const ROLE_OPTIONS: Array<{ value: MachineRole; label: string }> = [
  { value: "primary", label: "Home 常驻 VPS" },
  { value: "companion", label: "个人电脑" },
];

const OS_OPTIONS: Array<{ value: DeviceOs; label: string }> = [
  { value: "linux", label: "Linux" },
  { value: "macos", label: "macOS" },
  { value: "windows", label: "Windows" },
];

type Action = keyof typeof labels;
type Command = { action: "create" } | { action: Action; node: MachineNode; label: string };

const inferDeviceOs = (platform: string | null | undefined): DeviceOs => {
  const lower = (platform ?? "").toLowerCase();
  if (lower.includes("win")) return "windows";
  if (lower.includes("darwin") || lower.includes("mac")) return "macos";
  return "linux";
};

export function MachinesCard({ nodes }: { nodes: MachineNode[] }) {
  const [command, setCommand] = useState<Command | null>(null);
  return (
    <>
      <Card>
        <div className="flex items-center justify-between gap-2 px-4 py-3.5">
          <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
            <Monitor size={17} /> 设备
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {nodes.length}
            </span>
          </h2>
          <Button variant="ghost" size="sm" onClick={() => setCommand({ action: "create" })}>
            <Plus size={14} /> 添加设备
          </Button>
        </div>
        {nodes.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-muted-foreground">暂无设备</div>
        ) : (
          nodes.map((node) => {
            const duplicate = nodes.some((other) => other.id !== node.id && other.name === node.name);
            const label = duplicate ? `${node.name} (${node.id})` : node.name;
            return (
              <MachineRow
                key={node.id}
                node={node}
                label={label}
                onAction={(action) => setCommand({ action, node, label })}
              />
            );
          })
        )}
      </Card>
      {command && (
        <MachineDialog command={command} nodes={nodes} onClose={() => setCommand(null)} />
      )}
    </>
  );
}

function MachineRow({
  node,
  label,
  onAction,
}: {
  node: MachineNode;
  label: string;
  onAction: (action: Action) => void;
}) {
  const { toast } = useToast();
  const ping = useMutation({
    mutationFn: () => api.testCapability({ capability: "machine", node_id: node.id }),
    onSuccess: (result) => {
      const text = result.ok ? `已连通 · ${result.latency_ms}ms` : safeFailure(result.error);
      toast(`${label} · ${text}`, result.ok ? "success" : "error");
    },
    onError: (error) => toast(`${label} · ${safeFailure(error)}`, "error"),
  });

  const online = node.enabled && node.status === "online";
  const statusMap = { online: "在线", offline: "离线", connecting: "连接中", error: "异常" };
  const roleLabel = node.role === "primary" ? "Home" : "个人电脑";
  const trustLabel = node.trust_mode === "autonomous" ? "自动执行" : "高危需审批";

  const actions: Action[] = ["rename"];
  if (node.enabled) {
    actions.push(node.role === "primary" ? "makeCompanion" : "makePrimary");
    actions.push(node.trust_mode === "autonomous" ? "trustConfirm" : "trustAutonomous");
    actions.push("pair", "rotate", "disable");
  } else {
    actions.push("enable");
  }
  actions.push("remove");

  const meta = [
    roleLabel,
    trustLabel,
    node.hostname !== node.name && node.hostname,
    node.platform,
    node.protocol_version && `v${node.protocol_version}`,
    node.workspace_root,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="min-w-0 px-4 py-3">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium wrap-anywhere text-heading">{label}</span>
            {node.role === "primary" && <Status tone="info">Home</Status>}
            <Status tone={online ? "success" : "muted"}>
              {node.enabled ? statusMap[node.status] : "已停用"}
            </Status>
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">{meta}</div>
        </div>
        {node.enabled && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`测试连接 ${label}`}
            disabled={ping.isPending}
            onClick={() => ping.mutate()}
          >
            {ping.isPending && <Spinner className="size-3.5" />}测试连接
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
            aria-label={`${label} 操作`}
          >
            <MoreHorizontal size={16} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-(--available-height) overflow-y-auto">
            {actions.map((action) => (
              <DropdownMenuItem
                key={action}
                value={action}
                variant={action === "remove" ? "destructive" : "default"}
                onSelect={() => onAction(action)}
              >
                {labels[action]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function MachineDialog({
  command,
  nodes,
  onClose,
}: {
  command: Command;
  nodes: MachineNode[];
  onClose: () => void;
}) {
  const client = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState(command.action === "rename" ? command.node.name : "");
  const [role, setRole] = useState<MachineRole>("companion");
  const [os, setOs] = useState<DeviceOs>(
    command.action === "pair" ? inferDeviceOs(command.node.platform) : "linux",
  );
  // Purely client-side to build the SSH push command — never sent to the backend.
  const [sshTarget, setSshTarget] = useState("");
  const [pairing, setPairing] = useState<MachinePairing | null>(null);
  const [rotatedToken, setRotatedToken] = useState<MachineTokenRotateResponse | null>(null);

  const sshValidation =
    os !== "windows" && sshTarget.trim() ? validateSshTarget(sshTarget) : null;
  const sshError = sshValidation && !sshValidation.ok ? sshValidation.error : null;

  const save = useMutation({
    mutationFn: async () => {
      if (command.action === "create") {
        const res = await api.createMachine({
          name: name.trim(),
          role,
          trust_mode: defaultTrustModeForRole(role),
        });
        setPairing(res);
        return;
      }
      const id = command.node.id;
      switch (command.action) {
        case "pair":
          setPairing(await api.reissueMachinePairing(id));
          return;
        case "rotate":
          setRotatedToken(await api.rotateMachineToken(id));
          return;
        case "remove":
          await api.deleteMachine(id);
          break;
        case "rename":
          await api.patchMachine(id, { name: name.trim() });
          break;
        case "makePrimary":
          await api.patchMachine(id, { role: "primary", is_default: true });
          break;
        case "makeCompanion":
          await api.patchMachine(id, { role: "companion" });
          break;
        case "trustAutonomous":
          await api.patchMachine(id, { trust_mode: "autonomous" });
          break;
        case "trustConfirm":
          await api.patchMachine(id, { trust_mode: "confirm_high_risk" });
          break;
        case "enable":
        case "disable":
          await api.patchMachine(id, { enabled: command.action === "enable" });
          break;
      }
      onClose();
    },
    onSuccess: () => client.invalidateQueries({ queryKey: settingsKeys.overview }),
    onError: (error) => toast(safeFailure(error), "error"),
  });

  if (pairing) {
    const liveNode = nodes.find((node) => node.id === pairing.node.id) ?? pairing.node;
    return (
      <PairingStepDialog
        pairing={pairing}
        liveNode={liveNode}
        os={os}
        sshTarget={sshTarget}
        onSshTargetChange={setSshTarget}
        onReissue={setPairing}
        onClose={onClose}
      />
    );
  }

  if (rotatedToken) {
    return <RotatedTokenDialog credential={rotatedToken} onClose={onClose} />;
  }

  if (command.action === "create") {
    const valid = Boolean(name.trim()) && !sshError;
    return (
      <Modal
        open
        size="md"
        title="添加设备"
        onClose={() => !save.isPending && onClose()}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !save.isPending) save.mutate();
          }}
        >
          <Field label="设备名称">
            <Input
              name="name"
              aria-label="设备名称"
              required
              maxLength={64}
              placeholder="例如：amiri"
              value={name}
              readOnly={save.isPending}
              onValueChange={setName}
            />
          </Field>
          <div className="mb-4">
            <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
              设备角色
            </span>
            <RadioChipGroup
              aria-label="设备角色"
              options={ROLE_OPTIONS}
              value={role}
              onChange={(next) => {
                if (next) setRole(next);
              }}
            />
          </div>
          <div className="mb-4">
            <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
              系统
            </span>
            <RadioChipGroup
              aria-label="系统"
              options={OS_OPTIONS}
              value={os}
              onChange={(next) => {
                if (next) setOs(next);
              }}
            />
          </div>
          {os !== "windows" && (
            <Field label="SSH 目标（可选）">
              <Input
                name="ssh_target"
                aria-label="SSH 目标"
                className="font-mono text-[13px]"
                placeholder="root@1.2.3.4"
                value={sshTarget}
                aria-invalid={Boolean(sshError)}
                readOnly={save.isPending}
                onValueChange={setSshTarget}
              />
              {sshError && (
                <div className="mt-1.5">
                  <Status tone="error">{sshError}</Status>
                </div>
              )}
            </Field>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="brand" disabled={!valid || save.isPending}>
              {save.isPending && <Spinner />}下一步
            </Button>
          </div>
        </form>
      </Modal>
    );
  }

  if (command.action === "rename") {
    const valid = Boolean(name.trim()) && name.trim() !== command.node.name;
    return (
      <Modal
        open
        size="sm"
        title="重命名设备"
        onClose={() => !save.isPending && onClose()}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !save.isPending) save.mutate();
          }}
        >
          <Field label="设备名称">
            <Input
              name="name"
              aria-label="设备名称"
              required
              maxLength={64}
              value={name}
              readOnly={save.isPending}
              onValueChange={setName}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="brand" disabled={!valid || save.isPending}>
              {save.isPending && <Spinner />}保存
            </Button>
          </div>
        </form>
      </Modal>
    );
  }

  const { action, label } = command;
  const description = {
    pair: "旧配对码将立即失效。",
    rotate: "旧令牌将立即失效，当前连接将断开。",
    disable: "当前连接将断开。",
    remove: "连接和凭据将失效，设备文件和交付历史会保留。",
    makePrimary: undefined,
    makeCompanion: undefined,
    trustAutonomous: undefined,
    trustConfirm: undefined,
    enable: undefined,
  }[action];
  const positiveAction =
    action === "enable" ||
    action === "makePrimary" ||
    action === "pair" ||
    action === "trustConfirm";
  return (
    <ConfirmDialog
      open
      title={`「${label}」${labels[action]}？`}
      description={description}
      confirmLabel={labels[action]}
      variant={positiveAction ? "brand" : "destructive"}
      pending={save.isPending}
      onClose={onClose}
      onConfirm={() => save.mutate()}
    />
  );
}

function CommandRow({
  label,
  command,
  copyAriaLabel,
}: {
  label: string;
  command: string;
  copyAriaLabel: string;
}) {
  const { toast } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      toast(`已复制${label}`, "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-foreground/80">{label}</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={copyAriaLabel}
          onClick={() => void copy()}
        >
          <Copy size={12} /> 复制
        </Button>
      </div>
      <code
        data-agent-hidden
        className="block rounded-xl bg-muted px-3 py-2.5 font-mono text-[12px] leading-5 wrap-anywhere text-foreground select-all"
      >
        {command}
      </code>
    </div>
  );
}

function PairingStepDialog({
  pairing,
  liveNode,
  os,
  sshTarget,
  onSshTargetChange,
  onReissue,
  onClose,
}: {
  pairing: MachinePairing;
  liveNode: MachineNode;
  os: DeviceOs;
  sshTarget: string;
  onSshTargetChange: (next: string) => void;
  onReissue: (next: MachinePairing) => void;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const { toast } = useToast();
  const [expired, setExpired] = useState(() => Date.parse(pairing.expires_at) <= Date.now());
  const isOnline = liveNode.enabled && liveNode.status === "online";

  useEffect(() => {
    const MAX_TIMEOUT_MS = 2_147_483_647;
    let timer: number | undefined;
    const schedule = () => {
      const remaining = Date.parse(pairing.expires_at) - Date.now();
      if (remaining <= 0) {
        setExpired(true);
        return;
      }
      setExpired(false);
      timer = window.setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
    };
    schedule();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [pairing.expires_at]);

  const reissue = useMutation({
    mutationFn: () => api.reissueMachinePairing(pairing.node.id),
    onSuccess: (next) => {
      onReissue(next);
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast("配对码已更新", "success");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  const origin = window.location.origin;
  let installCommand = "";
  let installError: string | null = null;
  try {
    installCommand = buildInstallCommand({
      origin,
      os,
      pairingCode: pairing.pairing_code,
      installShPath: pairing.install_sh_path,
      installPs1Path: pairing.install_ps1_path,
    });
  } catch (error) {
    installError = error instanceof Error ? error.message : "无法生成安装命令";
  }

  const sshResult =
    os !== "windows" && sshTarget.trim() && !installError
      ? (() => {
          try {
            return buildSshPushCommand({
              target: sshTarget,
              origin,
              pairingCode: pairing.pairing_code,
              installShPath: pairing.install_sh_path,
            });
          } catch (error) {
            return { ok: false as const, error: error instanceof Error ? error.message : "命令无效" };
          }
        })()
      : null;

  return (
    <Modal
      open
      size="md"
      title={`安装并连接 · ${pairing.node.name}`}
      onClose={onClose}
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            disabled={reissue.isPending}
            onClick={() => reissue.mutate()}
          >
            {reissue.isPending && <Spinner />}重新生成
          </Button>
          <Button type="button" variant="brand" onClick={onClose}>
            完成
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {isOnline ? (
            <Status tone="success">已上线</Status>
          ) : expired ? (
            <Status tone="error">配对码已过期</Status>
          ) : (
            <Status tone="warning">等待连接</Status>
          )}
          <span className="text-xs text-muted-foreground tabular-nums">
            {isOnline
              ? [liveNode.hostname, liveNode.platform].filter(Boolean).join(" · ")
              : expired
                ? "请重新生成"
                : "10 分钟内有效"}
          </span>
        </div>

        {!isOnline && (
          <>
            {installError ? (
              <Status tone="error">{installError}</Status>
            ) : (
              <CommandRow
                label="目标机执行"
                command={installCommand}
                copyAriaLabel="复制安装命令"
              />
            )}

            {os !== "windows" && (
              <div className="space-y-2">
                <Field label="SSH 目标（本机推送）">
                  <Input
                    name="ssh_target_step2"
                    aria-label="SSH 目标"
                    className="font-mono text-[13px]"
                    placeholder="root@1.2.3.4"
                    value={sshTarget}
                    aria-invalid={Boolean(sshResult && !sshResult.ok)}
                    onValueChange={onSshTargetChange}
                  />
                </Field>
                {sshResult && !sshResult.ok && <Status tone="error">{sshResult.error}</Status>}
                {sshResult && sshResult.ok && (
                  <CommandRow
                    label="本机 SSH 一键推送"
                    command={sshResult.command}
                    copyAriaLabel="复制 SSH 推送命令"
                  />
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

function RotatedTokenDialog({
  credential,
  onClose,
}: {
  credential: MachineTokenRotateResponse;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(credential.plain_token);
      toast("已复制连接令牌", "success");
    } catch {
      toast("复制失败", "error");
    }
  };
  return (
    <Modal open title={`${credential.node.name} · 连接令牌`} onClose={onClose}>
      <div data-agent-hidden className="space-y-3">
        <code className="block rounded-xl bg-muted px-3 py-2.5 font-mono text-[12px] wrap-anywhere select-all">
          {credential.plain_token}
        </code>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Status tone="warning">仅显示一次</Status>
          <Button size="sm" variant="secondary" onClick={() => void copy()}>
            <Copy size={14} /> 复制连接令牌
          </Button>
        </div>
      </div>
    </Modal>
  );
}
