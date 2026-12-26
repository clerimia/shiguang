import type {
  MachineInstallation,
  MachineInstallationStatus,
  MachineNode,
  MachinePairing,
} from "@shiguang/shared";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Modal, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { api } from "@/lib/api";
import {
  buildInstallCommand,
  buildSshPushCommand,
  linuxInstaller,
  type InstallUser,
} from "./machineCommands";
import { safeFailure } from "./safeFailure";
import { settingsKeys } from "./sections";
import { Status, SwitchRow } from "./SettingsUi";

type Ticket = MachineInstallation | MachinePairing;
type DialogProps = {
  title: string;
  installation?: Ticket;
  error: Error | null;
  nodes: MachineNode[];
  onRetry: () => void;
  onClose: () => void;
};

export function MachineInstallationDialog({
  title,
  installation,
  error,
  nodes,
  onRetry,
  onClose,
}: DialogProps) {
  return (
    <Modal open title={title} onClose={onClose}>
      {error ? (
        <Problem message={safeFailure(error)} onRetry={onRetry} />
      ) : installation ? (
        <Installation
          key={"id" in installation ? installation.id : installation.expires_at}
          ticket={installation}
          nodes={nodes}
          onRetry={onRetry}
          onClose={onClose}
        />
      ) : (
        <Spinner />
      )}
    </Modal>
  );
}

function Problem({
  message,
  onRetry,
  label = "重新获取命令",
}: {
  message: string;
  onRetry: () => void;
  label?: string;
}) {
  return (
    <div className="space-y-5">
      <div role="alert" className="flex items-start gap-2 wrap-anywhere text-destructive">
        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-current" />
        {message}
      </div>
      <div className="flex justify-end">
        <Button onClick={onRetry}>{label}</Button>
      </div>
    </div>
  );
}

const stages = { checking: "检查环境", downloading: "下载程序", verifying: "校验签名" };
const pollInterval = 2000;

function awaitingPairing(stage: MachineInstallationStatus["stage"]) {
  return stage === "waiting" || stage in stages;
}

function Installation({
  ticket,
  nodes,
  onRetry,
  onClose,
}: Pick<DialogProps, "nodes" | "onRetry" | "onClose"> & { ticket: Ticket }) {
  const client = useQueryClient();
  const [now, setNow] = useState(Date.now);
  const expiresAt = Date.parse(ticket.expires_at);
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const atExpiry = remaining === 0;
  // A reissued code has no installation ID. Its existing connection cannot prove redemption.
  const session = "id" in ticket ? ticket : null;
  const [timedOut, setTimedOut] = useState(false);
  const poll = useQuery({
    // A request started before expiry cannot settle the final pairing check.
    queryKey: ["machine-installation", session?.id, atExpiry],
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (!session) throw new Error("缺少安装会话");
      const result = await api.machineInstallationStatus(session.id, signal);
      if (result.id !== session.id || result.role !== session.role)
        throw new Error("安装会话不匹配");
      return result;
    },
    enabled: ({ state }) => {
      if (!session || timedOut || state.status === "error") return false;
      const stage = state.data?.stage ?? session.stage;
      return stage === "paired" || (awaitingPairing(stage) && (!atExpiry || !state.data));
    },
    refetchInterval: ({ state }) =>
      state.data?.stage === "paired" || state.dataUpdatedAt + pollInterval < expiresAt
        ? pollInterval
        : false,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const status: MachineInstallationStatus | null = poll.data ?? session;
  const stage = status?.stage ?? "waiting";
  const nodeId = status?.node_id;
  const countingDown = awaitingPairing(stage) && !atExpiry;
  useEffect(() => {
    if (!countingDown) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    const deadline = window.setTimeout(tick, expiresAt - Date.now());
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(deadline);
    };
  }, [countingDown, expiresAt]);
  useEffect(() => {
    if (nodeId) void client.invalidateQueries({ queryKey: settingsKeys.overview });
  }, [client, nodeId, stage]);
  useEffect(() => {
    if (stage !== "paired" || timedOut) return;
    const timer = window.setTimeout(() => setTimedOut(true), 60_000);
    return () => window.clearTimeout(timer);
  }, [stage, timedOut]);

  if (stage === "online" && nodeId) {
    return (
      <VerifyConnection
        nodeId={nodeId}
        name={nodes.find((node) => node.id === nodeId)?.name}
        onClose={onClose}
      />
    );
  }
  const unpairedAtExpiry =
    atExpiry && awaitingPairing(stage) && (!session || (poll.isSuccess && !poll.isPlaceholderData));
  if (stage === "failed" || stage === "expired" || unpairedAtExpiry) {
    return (
      <Problem
        message={stage === "failed" ? status?.error || "安装失败" : "配对码已过期"}
        onRetry={onRetry}
      />
    );
  }
  let problem = null;
  if (poll.isError || stage === "online" || timedOut) {
    problem = (
      <Problem
        message={timedOut ? "已配对，设备未上线。请检查主机上的服务。" : "无法获取安装状态"}
        label="重试"
        onRetry={() => {
          setTimedOut(false);
          void poll.refetch();
        }}
      />
    );
    if (stage !== "waiting") return problem;
  }
  if (stage === "paired") return <Status tone="warning">已配对，等待设备上线</Status>;
  if (stage !== "waiting") {
    const visible = Object.entries(stages).slice(0, Object.keys(stages).indexOf(stage) + 1);
    return (
      <div role="status" className="flex flex-col gap-4">
        {visible.map(([key, text]) => (
          <Status key={key} tone={key === stage ? "warning" : "success"}>
            {key === "verifying" && ticket.install_sh_path !== linuxInstaller ? "校验安装包" : text}
          </Status>
        ))}
      </div>
    );
  }
  return (
    <>
      <div hidden={poll.isError}>
        <InstallCommand ticket={ticket} remaining={remaining} />
      </div>
      {problem}
    </>
  );
}

function VerifyConnection({
  nodeId,
  name,
  onClose,
}: {
  nodeId: string;
  name?: string;
  onClose: () => void;
}) {
  const test = useQuery({
    queryKey: ["machine-installation-test", nodeId],
    queryFn: ({ signal }) => api.testCapability({ capability: "machine", node_id: nodeId }, signal),
    gcTime: 0,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  if (test.isPending || test.isFetching) return <Status tone="warning">测试连接中</Status>;
  if (test.data?.ok !== true) {
    return (
      <Problem
        message={`已配对，${safeFailure(test.error ?? test.data?.error)}`}
        label="重新测试"
        onRetry={() => void test.refetch()}
      />
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3" role="status">
      <span className="min-w-0 flex-1 wrap-anywhere">{name ?? nodeId}</span>
      <Status tone="success">已上线</Status>
      <Button onClick={onClose}>完成</Button>
    </div>
  );
}

function InstallCommand({ ticket, remaining }: { ticket: Ticket; remaining: number }) {
  const { toast } = useToast();
  const [mode, setMode] = useState<"local" | "ssh">("local");
  const [target, setTarget] = useState("");
  const [user, setUser] = useState<InstallUser>("dedicated");
  const [confirmRoot, setConfirmRoot] = useState(false);
  const [browser, setBrowser] = useState(false);
  const [desktop, setDesktop] = useState(false);
  const existing = "node" in ticket;
  // The deployment's current installer can differ from an existing client's platform.
  const platform = existing ? ticket.node.platform?.toLowerCase() : "linux";
  const windows = platform?.startsWith("win");
  const linux = !platform || platform.startsWith("linux");
  const installShPath = linux ? ticket.install_sh_path : "/api/machine/install.sh";
  const go = installShPath === linuxInstaller;
  const options = {
    origin: window.location.origin,
    pairingCode: ticket.pairing_code,
    installShPath,
    user,
    browser,
    desktop,
    replace: existing && linux,
  };
  let command = "";
  let error = "";
  try {
    if (mode === "ssh") {
      const result = buildSshPushCommand({ ...options, target });
      if (result.ok) command = result.command;
      else if (target.trim()) error = result.error;
    } else {
      command = buildInstallCommand({
        ...options,
        os: windows ? "windows" : linux ? "linux" : "macos",
        installPs1Path: existing ? ticket.install_ps1_path : undefined,
      });
    }
  } catch (cause) {
    error = cause instanceof Error ? cause.message : "无法生成安装命令";
  }
  const copy = async () => {
    if (Date.now() >= Date.parse(ticket.expires_at)) return;
    try {
      await navigator.clipboard.writeText(command);
      toast("命令已复制", "success");
    } catch {
      toast("复制失败", "error");
    }
  };
  const time = [Math.floor(remaining / 60), remaining % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  return (
    <div className="space-y-4">
      {!windows && (
        <SegmentedControl<"local" | "ssh">
          aria-label="命令类型"
          value={mode}
          onValueChange={(next) => next && setMode(next)}
          className="w-full"
        >
          <SegmentedControlItem value="local">安装命令</SegmentedControlItem>
          <SegmentedControlItem value="ssh">本机 SSH 命令</SegmentedControlItem>
        </SegmentedControl>
      )}
      {mode === "ssh" && (
        <Input
          aria-label="SSH 目标"
          autoComplete="off"
          className="font-mono"
          placeholder="user@host:22"
          value={target}
          onValueChange={setTarget}
          aria-invalid={!!error}
        />
      )}
      {remaining > 0 && command && (
        <code
          data-agent-hidden
          className="block rounded-xl bg-muted p-4 font-mono text-[13px] leading-5 wrap-anywhere select-all"
        >
          {command}
        </code>
      )}
      {error && <Status tone="error">{error}</Status>}
      {go ? (
        <>
          <Status tone={user === "root" ? "error" : "muted"}>
            {user === "current"
              ? "当前非 root 账号"
              : `需管理员终端 · ${user === "root" ? "root" : "独立账号"}`}
          </Status>
          <Collapsible>
            <CollapsibleTrigger>
              <ChevronRight size={15} className="group-data-[open]:rotate-90" />
              高级选项
            </CollapsibleTrigger>
            <CollapsiblePanel className="mt-3 flex flex-wrap items-center justify-between gap-2">
              运行身份
              <RadioChipGroup<InstallUser>
                aria-label="运行身份"
                value={user}
                options={[
                  { value: "dedicated", label: "独立账号" },
                  { value: "current", label: "当前账号" },
                  { value: "root", label: "root" },
                ]}
                onChange={(next) => {
                  if (next === "root") setConfirmRoot(true);
                  else if (next) setUser(next);
                }}
              />
              {user !== "root" && (
                <div className="-mx-4 grow basis-full">
                  <SwitchRow label="浏览器 · 需 Chromium" checked={browser} onChange={setBrowser} />
                  <SwitchRow label="远程桌面 · 需 Xvfb" checked={desktop} onChange={setDesktop} />
                </div>
              )}
            </CollapsiblePanel>
          </Collapsible>
          {confirmRoot && (
            <ConfirmDialog
              open
              title="以 root 身份运行？"
              description="设备服务和执行的命令将拥有系统管理员权限。"
              confirmLabel="确认使用 root"
              onClose={() => setConfirmRoot(false)}
              onConfirm={() => {
                setBrowser(false);
                setDesktop(false);
                setUser("root");
                setConfirmRoot(false);
              }}
            />
          )}
        </>
      ) : (
        <Status tone="warning">
          {linux ? "需 Node.js ≥ 22 · 非 root 账号" : "需 Node.js ≥ 22"}
        </Status>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Status tone="warning">
          {existing ? "配对码有效期" : "等待连接"} <span className="tabular-nums">{time}</span>
        </Status>
        <Button
          disabled={!command || remaining === 0}
          aria-label={mode === "ssh" ? "复制本机 SSH 命令" : "复制安装命令"}
          onClick={() => void copy()}
        >
          <Copy />
          复制命令
        </Button>
      </div>
    </div>
  );
}
