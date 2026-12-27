import type { MachineNode, MachineRpcMethod } from "@shiguang/shared";
import { describe, expect, it } from "vitest";
import {
  authorizeMachineId,
  taskBrowser,
  taskMachine,
  type MachineAuthScope,
} from "../src/agent/machine-target";

const ALL_METHODS: MachineRpcMethod[] = [
  "list",
  "read",
  "write",
  "exec",
  "stat",
  "read_artifact_bytes",
  "browser",
  "view.release",
];

function makeNode(overrides: Partial<MachineNode> & Pick<MachineNode, "id" | "name">): MachineNode {
  const now = "2026-12-27T00:00:00.000Z";
  return {
    role: "server",
    trust_mode: "confirm_high_risk",
    capabilities: ALL_METHODS,
    protocol_version: 2,
    enabled: true,
    status: "online",
    has_token: true,
    masked_token: "sgm_***",
    workspace_root: "/srv/workspace",
    hostname: overrides.id,
    platform: "linux",
    node_version: "go1.24",
    uptime_sec: 120,
    disk_free_mb: 10240,
    last_heartbeat_at: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe("machine-target authorization scope", () => {
  it("allows only explicitly authorized Server A and blocks Server B across all RPC methods", () => {
    const serverA = makeNode({ id: "srv_a", name: "Server A", role: "server" });
    const serverB = makeNode({ id: "srv_b", name: "Server B", role: "server" });
    const nodes = [serverA, serverB];
    const scope: MachineAuthScope = { homeId: null, authorizedMachineIds: ["srv_a"] };

    expect(taskMachine(nodes, scope, "srv_a", "list").id).toBe("srv_a");
    expect(taskMachine(nodes, scope, "srv_a", "read").id).toBe("srv_a");
    expect(taskMachine(nodes, scope, "srv_a", "write").id).toBe("srv_a");
    expect(taskMachine(nodes, scope, "srv_a", "exec").id).toBe("srv_a");
    expect(taskMachine(nodes, scope, "srv_a", "read_artifact_bytes").id).toBe("srv_a");
    expect(authorizeMachineId(nodes, scope, "srv_a", "read_artifact_bytes").id).toBe("srv_a");
    expect(taskBrowser(nodes, scope, { node_id: "srv_a", action: "list" }).node.id).toBe("srv_a");
    expect(taskBrowser(nodes, scope, { node_id: "srv_a", action: "handoff" }).node.id).toBe(
      "srv_a",
    );

    const expectedError = "未授权操作设备 Server B (srv_b)，请先由主人明确指定目标设备";
    for (const method of ["list", "read", "write", "exec", "read_artifact_bytes"] as const) {
      expect(() => taskMachine(nodes, scope, "srv_b", method)).toThrow(expectedError);
    }
    expect(() => authorizeMachineId(nodes, scope, "srv_b", "read_artifact_bytes")).toThrow(
      expectedError,
    );
    expect(() => taskBrowser(nodes, scope, { node_id: "srv_b", action: "list" })).toThrow(
      expectedError,
    );
    expect(() => taskBrowser(nodes, scope, { node_id: "srv_b", action: "handoff" })).toThrow(
      expectedError,
    );
    // Omitted node_id must never fall back to authorized Server A when homeId is null.
    expect(() => taskMachine(nodes, scope, undefined, "list")).toThrow(
      "未指定设备，且没有可用的专属电脑",
    );
    expect(() => taskBrowser(nodes, scope, { action: "list" })).toThrow(
      "未指定设备，且没有可用的专属电脑",
    );
  });

  it("uses online primary Home when node_id is omitted and blocks unauthorized Server B", () => {
    const home = makeNode({
      id: "home_1",
      name: "Home",
      role: "primary",
      trust_mode: "autonomous",
      is_default: true,
    });
    const serverB = makeNode({ id: "srv_b", name: "Server B", role: "server" });
    const nodes = [home, serverB];
    const scope: MachineAuthScope = { homeId: "home_1", authorizedMachineIds: [] };

    expect(taskMachine(nodes, scope, undefined, "exec").id).toBe("home_1");
    expect(taskBrowser(nodes, scope, { action: "snapshot" }).node.id).toBe("home_1");
    expect(authorizeMachineId(nodes, scope, "home_1", "read_artifact_bytes").id).toBe("home_1");
    expect(() => taskMachine(nodes, scope, "srv_b", "read")).toThrow(
      "未授权操作设备 Server B (srv_b)，请先由主人明确指定目标设备",
    );
    expect(() => taskBrowser(nodes, scope, { node_id: "srv_b", action: "snapshot" })).toThrow(
      "未授权操作设备 Server B (srv_b)，请先由主人明确指定目标设备",
    );
  });

  it("revokes implicit Home access when the former Home is demoted to server", () => {
    const formerHome = makeNode({
      id: "home_1",
      name: "Former Home",
      role: "server",
      trust_mode: "confirm_high_risk",
    });
    const newHome = makeNode({
      id: "home_2",
      name: "New Home",
      role: "primary",
      trust_mode: "autonomous",
      is_default: true,
    });
    const nodes = [formerHome, newHome];
    const scope: MachineAuthScope = { homeId: "home_1", authorizedMachineIds: [] };
    const expectedError = "未授权操作设备 Former Home (home_1)，请先由主人明确指定目标设备";

    expect(() => taskMachine(nodes, scope, undefined, "list")).toThrow(expectedError);
    expect(() => taskMachine(nodes, scope, "home_1", "exec")).toThrow(expectedError);
    expect(() => authorizeMachineId(nodes, scope, "home_1", "read_artifact_bytes")).toThrow(
      expectedError,
    );
    expect(() => taskBrowser(nodes, scope, { action: "list" })).toThrow(expectedError);
    expect(() => taskBrowser(nodes, scope, { node_id: "home_1", action: "list" })).toThrow(
      expectedError,
    );
    // Must not silently redirect to the new primary Home either.
    expect(() => taskMachine(nodes, scope, "home_2", "list")).toThrow(
      "未授权操作设备 New Home (home_2)，请先由主人明确指定目标设备",
    );

    // Explicit authorization restores access to the demoted node with its current role/trust.
    const explicitScope: MachineAuthScope = { homeId: "home_1", authorizedMachineIds: ["home_1"] };
    expect(taskMachine(nodes, explicitScope, "home_1", "read").id).toBe("home_1");
    expect(
      taskBrowser(nodes, explicitScope, {
        node_id: "home_1",
        action: "open",
        url: "https://example.com",
      }).approval,
    ).not.toBeNull();
  });

  it("rejects unavailable or under-capable authorized Server A without falling back", () => {
    const home = makeNode({
      id: "home_1",
      name: "Home",
      role: "primary",
      trust_mode: "autonomous",
      is_default: true,
    });
    const serverB = makeNode({ id: "srv_b", name: "Server B", role: "server" });
    const scope: MachineAuthScope = { homeId: "home_1", authorizedMachineIds: ["srv_a"] };

    const disabledA = makeNode({ id: "srv_a", name: "Server A", enabled: false });
    expect(() => taskMachine([home, disabledA, serverB], scope, "srv_a", "read")).toThrow(
      "设备 srv_a 不可用",
    );

    const offlineA = makeNode({ id: "srv_a", name: "Server A", status: "offline" });
    expect(() => taskMachine([home, offlineA, serverB], scope, "srv_a", "exec")).toThrow(
      "设备 srv_a 不可用",
    );
    expect(() =>
      authorizeMachineId([home, offlineA, serverB], scope, "srv_a", "read_artifact_bytes"),
    ).toThrow("设备 srv_a 不可用");

    const missingCapA = makeNode({
      id: "srv_a",
      name: "Server A",
      capabilities: ["list", "read"],
    });
    expect(() => taskMachine([home, missingCapA, serverB], scope, "srv_a", "exec")).toThrow(
      "设备 Server A 不支持 exec",
    );
    expect(() =>
      taskBrowser([home, missingCapA, serverB], scope, { node_id: "srv_a", action: "list" }),
    ).toThrow("设备 Server A 不支持 browser");
    expect(() =>
      authorizeMachineId([home, missingCapA, serverB], scope, "srv_a", "read_artifact_bytes"),
    ).toThrow("设备 Server A 不支持 read_artifact_bytes");

    const missingReleaseA = makeNode({
      id: "srv_a",
      name: "Server A",
      capabilities: ["browser"],
    });
    expect(() =>
      taskBrowser([home, missingReleaseA, serverB], scope, { node_id: "srv_a", action: "handoff" }),
    ).toThrow("设备 Server A 不支持 view.release");
  });
});
