import type {
  MachineBrowserInput,
  MachineBrowserResult,
  MachineInstallation,
  MachineInstallationCreate,
  MachineInstallationStatus,
  MachineMaintenance,
  MachineView,
  MachineViewReleaseRequest,
  MachineViewReleaseResponse,
  MachineNode,
  MachineNodeUpdateRequest,
  MachinePairing,
  MachinePatch,
  MachineTokenRotateResponse,
  SuccessResponse,
} from "@shiguang/shared";
import { request, qs } from "@/lib/api";
export const machinesApi = {
  machineStatus: () =>
    request<{ machine: MachineNode | null }>("/api/settings/capabilities/machine"),
  updateMachine: (body: MachineNodeUpdateRequest) =>
    request<{ machine: MachineNode }>("/api/settings/capabilities/machine", {
      method: "PATCH",
      body,
    }),
  listMachines: () =>
    request<{ items: MachineNode[] }>("/api/settings/capabilities/machines", { cache: "no-store" }),
  createMachineInstallation: (body: MachineInstallationCreate) =>
    request<MachineInstallation>("/api/settings/capabilities/machines/installations", {
      method: "POST",
      cache: "no-store",
      body,
    }),
  machineInstallationStatus: (id: string, signal?: AbortSignal) =>
    request<MachineInstallationStatus>(
      `/api/settings/capabilities/machines/installations/${encodeURIComponent(id)}`,
      { cache: "no-store", signal },
    ),
  reissueMachinePairing: (id: string) =>
    request<MachinePairing>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/pairing`,
      {
        method: "POST",
        cache: "no-store",
      },
    ),
  patchMachine: (id: string, body: MachinePatch) =>
    request<MachineNode>(`/api/settings/capabilities/machines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      cache: "no-store",
      body,
    }),
  rotateMachineToken: (id?: string) =>
    request<MachineTokenRotateResponse>(
      id === undefined
        ? "/api/settings/capabilities/machine/rotate-token"
        : `/api/settings/capabilities/machines/${encodeURIComponent(id)}/rotate-token`,
      { method: "POST", cache: "no-store" },
    ),
  deleteMachine: (id: string) =>
    request<SuccessResponse>(`/api/settings/capabilities/machines/${encodeURIComponent(id)}`, {
      method: "DELETE",
      cache: "no-store",
    }),
  machineBrowser: (id: string, body: MachineBrowserInput) =>
    request<MachineBrowserResult>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/browser`,
      {
        method: "POST",
        cache: "no-store",
        body,
      },
    ),

  machineMaintenance: (id: string, body: MachineMaintenance) =>
    request<{ accepted: true }>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/maintenance`,
      { method: "POST", cache: "no-store", body },
    ),
  machineRelease: (id: string, body: MachineViewReleaseRequest = {}) =>
    request<MachineViewReleaseResponse>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/release`,
      { method: "POST", cache: "no-store", body },
    ),
  machineView: (id: string, view: MachineView) => {
    const url = new URL(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/view${qs(view)}`,
      window.location.origin,
    );
    url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url.href);
    socket.binaryType = "arraybuffer";
    return socket;
  },
};
