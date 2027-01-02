import { queryKeys } from "@/lib/query-keys";
import { machinesApi } from "@/features/machines";
import { settingsApi } from "./api";
import type {
  MachineInstallation,
  MachineInstallationCreate,
  MachineInstallationStatus,
  MachineNode,
  MachinePairing,
} from "@shiguang/shared";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { invalidateMachineQueries } from "@/lib/query-keys";
import {
  resolveInstallPlatform,
  resolveTicketCommand,
  type InstallUser,
  type ResolvedInstallPlatform,
} from "@/lib/machine-commands";

export type MachineTicket = MachineInstallation | MachinePairing;
export type MachineInstallTarget = MachineInstallationCreate | { node: MachineNode };

export const ONBOARDING_STAGES = {
  checking: "检查环境",
  downloading: "下载程序",
  verifying: "校验签名",
} as const;

export const ONBOARDING_POLL_INTERVAL_MS = 2000;
export const PAIRED_ONLINE_TIMEOUT_MS = 60_000;

export function awaitingPairing(stage: MachineInstallationStatus["stage"]): boolean {
  return stage === "waiting" || stage in ONBOARDING_STAGES;
}

export function isExistingNodeTicket(ticket: MachineTicket): ticket is MachinePairing {
  return "node" in ticket;
}

export function formatCountdown(remainingSeconds: number): string {
  const safe = Math.max(0, remainingSeconds);
  return [Math.floor(safe / 60), safe % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

export function deriveTicketPlatform(ticket: MachineTicket): ResolvedInstallPlatform {
  const existing = isExistingNodeTicket(ticket);
  return resolveInstallPlatform({
    isExistingNode: existing,
    platform: existing ? ticket.node.platform : "linux",
    installShPath: ticket.install_sh_path,
    installPs1Path: existing ? ticket.install_ps1_path : undefined,
  });
}

export function deriveTicketCommand({
  ticket,
  origin,
  mode,
  target,
  user,
  browser,
  desktop,
}: {
  ticket: MachineTicket;
  origin: string;
  mode: "local" | "ssh";
  target: string;
  user: InstallUser;
  browser: boolean;
  desktop: boolean;
}): { command: string; error: string; platform: ResolvedInstallPlatform } {
  const platform = deriveTicketPlatform(ticket);
  const { command, error } = resolveTicketCommand({
    platform,
    origin,
    pairingCode: ticket.pairing_code,
    mode,
    target,
    user,
    browser,
    desktop,
  });
  return { command, error, platform };
}

export function useMachineTicketLauncher() {
  const mutation = useMutation({
    gcTime: 0,
    mutationFn: async (target: MachineInstallTarget): Promise<MachineTicket> =>
      "node" in target
        ? machinesApi.reissueMachinePairing(target.node.id)
        : machinesApi.createMachineInstallation(target),
  });

  return {
    target: mutation.variables,
    installation: mutation.data,
    error: mutation.error,
    isPending: mutation.isPending,
    launch: (target: MachineInstallTarget, onSuccess?: (ticket: MachineTicket) => void) =>
      mutation.mutate(target, onSuccess ? { onSuccess } : undefined),
    retry: () => {
      if (mutation.variables) mutation.mutate(mutation.variables);
    },
    close: () => mutation.reset(),
  };
}

export type MachineInstallationPhase =
  | { kind: "online"; nodeId: string }
  | { kind: "failed"; message: string }
  | { kind: "expired" }
  | { kind: "poll_error"; message: string; stage: MachineInstallationStatus["stage"] }
  | { kind: "paired" }
  | { kind: "progress"; stage: keyof typeof ONBOARDING_STAGES }
  | { kind: "command" };

export function useMachineInstallationSession(ticket: MachineTicket) {
  const queryClient = useQueryClient();
  const [now, setNow] = useState(Date.now);
  const [timedOut, setTimedOut] = useState(false);

  const expiresAt = Date.parse(ticket.expires_at);
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const atExpiry = remaining === 0;
  // A reissued code has no installation ID. Its existing connection cannot prove redemption.
  const session = "id" in ticket ? ticket : null;

  const poll = useQuery({
    // A request started before expiry cannot settle the final pairing check.
    queryKey: queryKeys.machineInstallation(session?.id, atExpiry),
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (!session) throw new Error("缺少安装会话");
      const result = await machinesApi.machineInstallationStatus(session.id, signal);
      if (result.id !== session.id || result.role !== session.role) {
        throw new Error("安装会话不匹配");
      }
      return result;
    },
    enabled: ({ state }) => {
      if (!session || timedOut || state.status === "error") return false;
      const stage = state.data?.stage ?? session.stage;
      return stage === "paired" || (awaitingPairing(stage) && (!atExpiry || !state.data));
    },
    refetchInterval: ({ state }) =>
      state.data?.stage === "paired" ||
      state.dataUpdatedAt + ONBOARDING_POLL_INTERVAL_MS < expiresAt
        ? ONBOARDING_POLL_INTERVAL_MS
        : false,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const status: MachineInstallationStatus | null = poll.data ?? session;
  const stage = status?.stage ?? "waiting";
  const nodeId = status?.node_id ?? null;
  const countingDown = awaitingPairing(stage) && !atExpiry;

  useEffect(() => {
    if (!countingDown) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    const deadline = window.setTimeout(tick, Math.max(0, expiresAt - Date.now()));
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(deadline);
    };
  }, [countingDown, expiresAt]);

  useEffect(() => {
    if (nodeId) void invalidateMachineQueries(queryClient);
  }, [queryClient, nodeId, stage]);

  useEffect(() => {
    if (stage !== "paired" || timedOut) return;
    const timer = window.setTimeout(() => setTimedOut(true), PAIRED_ONLINE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [stage, timedOut]);

  const retryPoll = () => {
    setTimedOut(false);
    void poll.refetch();
  };

  let phase: MachineInstallationPhase;
  const unpairedAtExpiry =
    atExpiry && awaitingPairing(stage) && (!session || (poll.isSuccess && !poll.isPlaceholderData));

  if (stage === "online" && nodeId) {
    phase = { kind: "online", nodeId };
  } else if (stage === "failed") {
    phase = { kind: "failed", message: status?.error || "安装失败" };
  } else if (stage === "expired" || unpairedAtExpiry) {
    phase = { kind: "expired" };
  } else if (poll.isError || stage === "online" || timedOut) {
    phase = {
      kind: "poll_error",
      stage,
      message: timedOut ? "已配对，设备未上线。请检查主机上的服务。" : "无法获取安装状态",
    };
  } else if (stage === "paired") {
    phase = { kind: "paired" };
  } else if (stage !== "waiting") {
    phase = { kind: "progress", stage };
  } else {
    phase = { kind: "command" };
  }

  return {
    phase,
    remaining,
    stage,
    nodeId,
    pollError: poll.isError,
    retryPoll,
  };
}

export function useMachineOnlineProbe(nodeId: string) {
  return useQuery({
    queryKey: queryKeys.machineTest(nodeId),
    queryFn: ({ signal }) =>
      settingsApi.testCapability({ capability: "machine", node_id: nodeId }, signal),
    gcTime: 0,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}
