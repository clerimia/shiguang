import { machinesApi } from "@/features/machines";
import type { MachineNode } from "@shiguang/shared";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { type MachineTicket, useMachineTicketLauncher } from "@/features/settings";
import { queryKeys } from "@/lib/query-keys";
import { AvatarMark } from "./WelcomeChrome";

export type MachineInstallDialogProps = {
  title: string;
  installation?: MachineTicket;
  error: Error | null;
  nodes: MachineNode[];
  onRetry: () => void;
  onClose: () => void;
};

export function MachineStep({
  onSelected,
  renderInstallDialog,
}: {
  onSelected: (role: "primary" | "server") => void;
  // 由页面层注入安装弹窗，避免 components/ 反向依赖 pages/settings/。
  renderInstallDialog: (props: MachineInstallDialogProps) => ReactNode;
}) {
  const installer = useMachineTicketLauncher();
  const nodes = useQuery({
    queryKey: queryKeys.welcomeMachines,
    queryFn: machinesApi.listMachines,
    retry: false,
  });
  const install = (role: "primary" | "server") => {
    installer.launch({ role }, () => onSelected(role));
  };
  const targetRole =
    installer.target && !("node" in installer.target) ? installer.target.role : null;
  return (
    <div className="space-y-6">
      <AvatarMark avatar={{ kind: "preset", id: "11" }} size="small" />
      <h1 className="text-3xl font-normal text-heading">连接你的 Linux 电脑</h1>
      {installer.error && (
        <p role="alert" className="text-sm text-destructive">
          {installer.error.message}
        </p>
      )}
      <div className="space-y-2">
        <button
          type="button"
          className="flex w-full items-center justify-between rounded-2xl bg-white/60 p-4 text-left shadow-soft"
          onClick={() => install("primary")}
        >
          <span>
            <span className="block text-base text-heading">给我一台专属电脑</span>
            <span className="text-xs text-muted-foreground">默认自主执行</span>
          </span>
          <ChevronRight />
        </button>
        <button
          type="button"
          className="flex w-full items-center justify-between rounded-2xl bg-white/60 p-4 text-left shadow-soft"
          onClick={() => install("server")}
        >
          <span>
            <span className="block text-base text-heading">让我管理你的服务器</span>
            <span className="text-xs text-muted-foreground">高危操作需确认</span>
          </span>
          <ChevronRight />
        </button>
      </div>
      {nodes.data?.items.length ? (
        <p className="text-sm text-muted-foreground">已有 {nodes.data.items.length} 台设备</p>
      ) : null}
      {targetRole &&
        renderInstallDialog({
          title: targetRole === "primary" ? "添加专属电脑" : "添加服务器",
          installation: installer.installation,
          error: installer.error,
          nodes: nodes.data?.items ?? [],
          onRetry: installer.retry,
          onClose: installer.close,
        })}
    </div>
  );
}
