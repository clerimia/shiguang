import type { MachineNode } from "@shiguang/shared";
import { describe, expect, it } from "vitest";
import { taskMachine, machineApproval } from "../src/agent/machine-target";
import { TOOL_SETS } from "../src/agent/profile";

const server: MachineNode = {
  id: "mach_srv",
  name: "web",
  role: "server",
  enabled: true,
  trust_mode: "confirm_high_risk",
  status: "online",
  capabilities: ["exec", "write"],
  has_token: true,
  masked_token: null,
  workspace_root: "workspace",
  hostname: null,
  platform: null,
  node_version: null,
  uptime_sec: null,
  disk_free_mb: null,
  last_heartbeat_at: null,
  created_at: "",
  updated_at: "",
};
const home: MachineNode = { ...server, id: "mach_home", role: "primary", trust_mode: "autonomous" };

describe("Task machine targeting", () => {
  it("keeps server selection explicit, and does not replace an unavailable pinned Home", () => {
    expect(TOOL_SETS.task).toContain("device_list");
    expect(TOOL_SETS.channel_root).not.toContain("device_list");
    expect(
      taskMachine([server, home], { homeId: home.id, authorizedMachineIds: [] }, undefined, "exec"),
    ).toBe(home);
    expect(
      taskMachine([server], { homeId: null, authorizedMachineIds: [server.id] }, server.id, "exec"),
    ).toBe(server);
    expect(() =>
      taskMachine([server], { homeId: null, authorizedMachineIds: [] }, server.id, "exec"),
    ).toThrow();
    expect(() =>
      taskMachine([server], { homeId: null, authorizedMachineIds: [] }, undefined, "exec"),
    ).toThrow();
    expect(() =>
      taskMachine(
        [server, home],
        { homeId: "old_home", authorizedMachineIds: [] },
        undefined,
        "write",
      ),
    ).toThrow();
    expect(() =>
      taskMachine(
        [server, home],
        { homeId: home.id, authorizedMachineIds: [server.id] },
        server.id,
        "read",
      ),
    ).toThrow();
    expect(() =>
      taskMachine([server, home], { homeId: home.id, authorizedMachineIds: [] }, "", "exec"),
    ).toThrow();
  });
  it("applies policy to the chosen device rather than the preferred one", () => {
    expect(machineApproval(server, "exec", "df -h")).toBeNull();
    expect(machineApproval(server, "exec", "systemctl restart demo")).toMatchObject({
      riskLevel: "critical",
      payload: { node_id: server.id },
    });
    expect(machineApproval(server, "write", ".env")).toMatchObject({ riskLevel: "high" });
    expect(machineApproval(home, "exec", "systemctl restart demo")).toBeNull();
  });
});
