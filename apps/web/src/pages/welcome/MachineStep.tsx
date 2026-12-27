import type { MachineInstallation, MachineInstallationStatus, MachineNode } from "@shiguang/shared";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { ConfirmDialog, Modal, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { MachineInstallationDialog } from "../settings/MachineInstallationDialog";
import { safeFailure } from "../settings/safeFailure";
import { Status } from "../settings/SettingsUi";
import {
  clearStoredInstallationId,
  readStoredInstallationId,
  saveStoredInstallationId,
} from "./data";

type InstallRole = "primary" | "server";

const STAGE_LABELS: Record<MachineInstallationStatus["stage"], string> = {
  waiting: "等待连接",
  checking: "检查环境",
  downloading: "下载程序",
  verifying: "校验签名",
  paired: "已配对，等待上线",
  online: "已配对上线",
  failed: "安装失败",
  expired: "配对码已过期",
};

const awaitingPairing = (stage?: MachineInstallationStatus["stage"]) =>
  stage === "waiting" ||
  stage === "checking" ||
  stage === "downloading" ||
  stage === "verifying";

function ResumedInstallationModal({
  id,
  onClose,
  onRestart,
  onDiscard,
  onVerified,
}: {
  id: string;
  onClose: () => void;
  onRestart: (role: InstallRole) => void;
  onDiscard: () => void;
  onVerified: () => void;
}) {
  const client = useQueryClient();
  const [atExpiry, setAtExpiry] = useState(false);

  const poll = useQuery({
    // A request started before expiry cannot settle the final pairing check.
    queryKey: ["welcome-machine-installation", id, atExpiry],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => api.machineInstallationStatus(id, signal),
    refetchInterval: ({ state }) => {
      const data = state.data;
      if (!data) return 2000;
      if (data.stage === "paired") return 2000;
      if (awaitingPairing(data.stage)) {
        const deadline = Date.parse(data.expires_at);
        return Number.isFinite(deadline) && state.dataUpdatedAt + 2000 < deadline ? 2000 : false;
      }
      return false;
    },
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const status = poll.data;
  const nodeId = status?.stage === "online" ? status.node_id : null;

  useEffect(() => {
    if (!status || !awaitingPairing(status.stage) || atExpiry) return;
    const deadline = Date.parse(status.expires_at);
    if (!Number.isFinite(deadline)) return;
    const delay = deadline - Date.now();
    if (delay <= 0) {
      setAtExpiry(true);
      return;
    }
    const timer = window.setTimeout(() => setAtExpiry(true), delay);
    return () => window.clearTimeout(timer);
  }, [status, atExpiry]);

  const verify = useQuery({
    queryKey: ["welcome-machine-verify", nodeId],
    enabled: Boolean(nodeId),
    queryFn: ({ signal }) => {
      if (!nodeId) throw new Error("缺少节点 ID");
      return api.testCapability({ capability: "machine", node_id: nodeId }, signal);
    },
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (verify.data?.ok) {
      clearStoredInstallationId();
      void client.invalidateQueries({ queryKey: ["welcome-machines"] });
      onVerified();
    }
  }, [verify.data?.ok, client, onVerified]);

  const role: InstallRole = status?.role ?? "server";

  return (
    <Modal open title="安装进度" onClose={onClose}>
      {poll.isPending ? (
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      ) : poll.isError ? (
        <div className="space-y-4">
          <Status tone="error">{safeFailure(poll.error)}</Status>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onDiscard}>
              关闭记录
            </Button>
            <Button onClick={() => void poll.refetch()}>重试</Button>
          </div>
        </div>
      ) : status?.stage === "online" && nodeId ? (
        verify.isPending || verify.isFetching ? (
          <Status tone="warning">测试连接中</Status>
        ) : verify.data?.ok ? (
          <div className="flex flex-wrap items-center gap-3" role="status">
            <Status tone="success">已上线</Status>
            <Button className="ml-auto" onClick={onClose}>
              完成
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <Status tone="error">已配对，{safeFailure(verify.error ?? verify.data?.error)}</Status>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                关闭
              </Button>
              <Button onClick={() => void verify.refetch()}>重新测试</Button>
            </div>
          </div>
        )
      ) : (
        <div className="space-y-4">
          <Status
            tone={status?.stage === "failed" || status?.stage === "expired" ? "error" : "warning"}
          >
            {status?.error || (status ? STAGE_LABELS[status.stage] : "等待连接")}
          </Status>
          <div className="flex flex-wrap justify-end gap-2">
            {(status?.stage === "failed" ||
              status?.stage === "expired" ||
              status?.stage === "waiting") && (
              <>
                <Button variant="ghost" onClick={onDiscard}>
                  移除记录
                </Button>
                <Button variant="brand" onClick={() => onRestart(role)}>
                  重新获取命令
                </Button>
              </>
            )}
            <Button variant="secondary" onClick={onClose}>
              关闭
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function MachineStep({
  botName,
  onHasConnection,
}: {
  botName: string;
  onHasConnection: (connected: boolean) => void;
}) {
  const client = useQueryClient();
  const machinesQuery = useQuery({
    queryKey: ["welcome-machines"],
    queryFn: api.listMachines,
  });
  const nodes: MachineNode[] = machinesQuery.data?.items ?? [];
  const home = nodes.find((node) => node.role === "primary");

  const [pendingRole, setPendingRole] = useState<InstallRole | null>(null);
  const [storedId, setStoredId] = useState<string | null>(() => readStoredInstallationId());
  const [resuming, setResuming] = useState(false);
  const [verifiedNode, setVerifiedNode] = useState(false);
  const [activeTicket, setActiveTicket] = useState<MachineInstallation | null>(null);
  const [activeRole, setActiveRole] = useState<InstallRole | null>(null);
  const [installError, setInstallError] = useState<Error | null>(null);

  useEffect(() => {
    onHasConnection(nodes.length > 0 || verifiedNode || Boolean(storedId));
  }, [nodes.length, verifiedNode, storedId, onHasConnection]);

  const create = useMutation({
    gcTime: 0,
    mutationFn: (role: InstallRole) => api.createMachineInstallation({ role }),
    onSuccess: (ticket) => {
      saveStoredInstallationId(ticket.id);
      setStoredId(ticket.id);
      setResuming(false);
      setInstallError(null);
      setActiveTicket(ticket);
    },
    onError: (err) => {
      setInstallError(err instanceof Error ? err : new Error("创建安装会话失败"));
    },
  });

  const startInstall = (role: InstallRole) => {
    setPendingRole(null);
    setActiveRole(role);
    setInstallError(null);
    setActiveTicket(null);
    create.mutate(role);
  };

  const closeActive = () => {
    setActiveRole(null);
    setActiveTicket(null);
    setInstallError(null);
    create.reset();
    void client.invalidateQueries({ queryKey: ["welcome-machines"] });
  };

  const options: Array<{ role: InstallRole; title: string; permission: string }> = home
    ? [{ role: "server", title: `让${botName}管理我的服务器`, permission: "高危操作需确认" }]
    : [
        { role: "primary", title: `给${botName}一台专属电脑`, permission: "默认自主执行" },
        { role: "server", title: `让${botName}管理我的服务器`, permission: "高危操作需确认" },
      ];

  return (
    <div className="mt-6 space-y-2">
      {home && (
        <div className="pb-2">
          <Status tone={home.status === "online" ? "success" : "muted"}>{home.name}</Status>
        </div>
      )}

      {options.map(({ role, title, permission }) => (
        <button
          key={role}
          type="button"
          aria-label={title}
          onClick={() => setPendingRole(role)}
          className="flex min-h-16 w-full items-center justify-between gap-3 py-4 text-left transition-colors outline-none hover:text-info focus-visible:ring-2 focus-visible:ring-info"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-[18px] leading-6 wrap-anywhere text-heading">{title}</span>
            <span className="mt-1 block text-sm text-muted-foreground">{permission}</span>
          </span>
          <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
        </button>
      ))}

      {storedId && !activeRole && (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3">
          <Status tone="warning">有未完成的安装</Status>
          <Button variant="secondary" size="sm" onClick={() => setResuming(true)}>
            查看进度
          </Button>
        </div>
      )}

      {pendingRole && (
        <ConfirmDialog
          open
          variant="brand"
          title={pendingRole === "primary" ? "连接专属电脑" : "连接受管服务器"}
          description={
            pendingRole === "primary"
              ? "需自备 Linux 主机。专属电脑默认允许自主执行操作。"
              : "需自备 Linux 主机。高危操作执行前会请求确认。"
          }
          confirmLabel="获取安装命令"
          onClose={() => setPendingRole(null)}
          onConfirm={() => startInstall(pendingRole)}
        />
      )}

      {activeRole && (
        <MachineInstallationDialog
          title={activeRole === "primary" ? "添加专属电脑" : "添加服务器"}
          installation={activeTicket ?? undefined}
          error={installError}
          nodes={nodes}
          onRetry={() => startInstall(activeRole)}
          onClose={closeActive}
        />
      )}

      {resuming && storedId && (
        <ResumedInstallationModal
          id={storedId}
          onClose={() => setResuming(false)}
          onDiscard={() => {
            clearStoredInstallationId();
            setStoredId(null);
            setResuming(false);
          }}
          onRestart={(role) => {
            setResuming(false);
            setPendingRole(role);
          }}
          onVerified={() => setVerifiedNode(true)}
        />
      )}
    </div>
  );
}
