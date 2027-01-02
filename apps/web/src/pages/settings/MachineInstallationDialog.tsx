import type { MachineNode } from "@shiguang/shared";
import { ChevronRight, Copy } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Modal, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Status } from "@/components/ui/status";
import {
  deriveTicketCommand,
  formatCountdown,
  isExistingNodeTicket,
  ONBOARDING_STAGES,
  useMachineInstallationSession,
  useMachineOnlineProbe,
  type MachineTicket,
} from "@/lib/machine-onboarding-session";
import type { InstallUser } from "@/lib/machine-commands";
import { safeFailure } from "./safeFailure";
import { SwitchRow } from "./SettingsUi";

type DialogProps = {
  title: string;
  installation?: MachineTicket;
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

function Installation({
  ticket,
  nodes,
  onRetry,
  onClose,
}: Pick<DialogProps, "nodes" | "onRetry" | "onClose"> & { ticket: MachineTicket }) {
  const { phase, remaining, pollError, retryPoll } = useMachineInstallationSession(ticket);
  const { platform } = deriveTicketCommand({
    ticket,
    origin: window.location.origin,
    mode: "local",
    target: "",
    user: "dedicated",
    browser: false,
    desktop: false,
  });

  if (phase.kind === "online") {
    return (
      <VerifyConnection
        nodeId={phase.nodeId}
        name={nodes.find((node) => node.id === phase.nodeId)?.name}
        onClose={onClose}
      />
    );
  }
  if (phase.kind === "failed") {
    return <Problem message={phase.message} onRetry={onRetry} />;
  }
  if (phase.kind === "expired") {
    return <Problem message="配对码已过期" onRetry={onRetry} />;
  }
  if (phase.kind === "poll_error" && phase.stage !== "waiting") {
    return <Problem message={phase.message} label="重试" onRetry={retryPoll} />;
  }
  if (phase.kind === "paired") {
    return <Status tone="warning">已配对，等待设备上线</Status>;
  }
  if (phase.kind === "progress") {
    const keys = Object.keys(ONBOARDING_STAGES) as Array<keyof typeof ONBOARDING_STAGES>;
    const visible = keys.slice(0, keys.indexOf(phase.stage) + 1);
    return (
      <div role="status" className="flex flex-col gap-4">
        {visible.map((key) => (
          <Status key={key} tone={key === phase.stage ? "warning" : "success"}>
            {key === "verifying" && !platform.isGoInstaller ? "校验安装包" : ONBOARDING_STAGES[key]}
          </Status>
        ))}
      </div>
    );
  }
  return (
    <>
      <div hidden={pollError}>
        <InstallCommand ticket={ticket} remaining={remaining} />
      </div>
      {phase.kind === "poll_error" && (
        <Problem message={phase.message} label="重试" onRetry={retryPoll} />
      )}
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
  const test = useMachineOnlineProbe(nodeId);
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

function InstallCommand({ ticket, remaining }: { ticket: MachineTicket; remaining: number }) {
  const { toast } = useToast();
  const [mode, setMode] = useState<"local" | "ssh">("local");
  const [target, setTarget] = useState("");
  const [user, setUser] = useState<InstallUser>("dedicated");
  const [confirmRoot, setConfirmRoot] = useState(false);
  const [browser, setBrowser] = useState(false);
  const [desktop, setDesktop] = useState(false);

  const existing = isExistingNodeTicket(ticket);
  const { command, error, platform } = deriveTicketCommand({
    ticket,
    origin: window.location.origin,
    mode,
    target,
    user,
    browser,
    desktop,
  });

  const copy = async () => {
    if (Date.now() >= Date.parse(ticket.expires_at)) return;
    try {
      await navigator.clipboard.writeText(command);
      toast("命令已复制", "success");
    } catch {
      toast("复制失败", "error");
    }
  };
  const time = formatCountdown(remaining);
  return (
    <div className="space-y-4">
      {!platform.windows && (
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
      {platform.isGoInstaller ? (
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
          {platform.linux ? "需 Node.js ≥ 22 · 非 root 账号" : "需 Node.js ≥ 22"}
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
