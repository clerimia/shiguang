import { describe, expect, it } from "vitest";
import samples from "../../../apps/machine/go/testdata/protocol.json";
import compatibility from "../../../apps/machine/go/testdata/compatibility.json";
import {
  MACHINE_CLIENT_MINIMUM_VERSION,
  MACHINE_PROTOCOL_MAX_VERSION,
  MACHINE_PROTOCOL_MIN_VERSION,
  MACHINE_V1_METHODS,
  machineClientStatus,
  machineHelloMethods,
  machineReleaseIsNewer,
  machineCapabilityMethodSchema,
  machineHelloSchema,
  machineRpcRequestSchema,
  machineRpcResponseSchema,
} from "./machine";
import {
  machineInstallationCreateSchema,
  machineInstallationProgressSchema,
  machineInstallationStatusSchema,
  machinePairingSchema,
} from "./contracts";

describe("Machine version compatibility shared with the Go client", () => {
  it("pins the accepted protocol range and minimum client version", () => {
    expect([MACHINE_PROTOCOL_MIN_VERSION, MACHINE_PROTOCOL_MAX_VERSION]).toEqual([
      compatibility.protocol.minimum,
      compatibility.protocol.maximum,
    ]);
    expect(MACHINE_CLIENT_MINIMUM_VERSION).toBe(compatibility.client.minimum);
    expect(samples.hello.protocolVersion).toBeLessThanOrEqual(MACHINE_PROTOCOL_MAX_VERSION);
    expect(samples.hello.protocolVersion).toBeGreaterThanOrEqual(MACHINE_PROTOCOL_MIN_VERSION);
  });

  it.each(compatibility.versions)("classifies client $nodeVersion as $status", (row) => {
    expect(machineClientStatus(row.nodeVersion, compatibility.client)).toBe(row.status);
  });

  it.each(compatibility.hellos)("$name", ({ hello, accepted, methods }) => {
    const parsed = machineHelloSchema.safeParse(hello);
    expect(parsed.success).toBe(accepted);
    if (parsed.success) {
      expect(machineHelloMethods(parsed.data, compatibility.client)).toEqual(methods);
    }
  });

  it.each(compatibility.releases)("$name", ({ current, offered, update }) => {
    expect(machineReleaseIsNewer(offered, current)).toBe(update);
  });
});

describe("Linux Machine protocol", () => {
  it("parses the same v2 frames as the Go daemon", () => {
    const hello = machineHelloSchema.parse(samples.hello);
    expect(hello.protocolVersion).toBe(2);
    expect(new Set(hello.capabilities)).toEqual(new Set(MACHINE_V1_METHODS));
    expect(samples.responses).toHaveLength(samples.requests.length);
    for (const [index, frame] of samples.requests.entries()) {
      const request = machineRpcRequestSchema.parse(frame);
      const response = machineRpcResponseSchema.parse(samples.responses[index]);
      expect(response).toMatchObject({ id: request.id, method: request.method });
    }
  });
  it("accepts neither a self-reported success nor a leaked installation secret", () => {
    const pairing_code = "pair_" + "a".repeat(32);
    expect(machineInstallationCreateSchema.safeParse({ role: "companion" }).success).toBe(false);
    expect(
      machineInstallationProgressSchema.safeParse({ pairing_code, stage: "online" }).success,
    ).toBe(false);
    const status = {
      id: "install_example",
      role: "server",
      stage: "waiting",
      expires_at: new Date().toISOString(),
      node_id: null,
      error: null,
    };
    expect(machineInstallationStatusSchema.parse(status)).toEqual(status);
    expect(machineInstallationStatusSchema.safeParse({ ...status, pairing_code }).success).toBe(
      false,
    );
  });
  it("matches Go visual RPC space constraints", () => {
    const browser = (spaceId?: number) =>
      machineRpcRequestSchema.safeParse({
        type: "rpc_request",
        id: "browser_test",
        method: "browser",
        params: { action: "list", ...(spaceId === undefined ? {} : { spaceId }) },
      }).success;
    expect(browser()).toBe(true);
    expect(browser(1)).toBe(true);
    expect(browser(2)).toBe(true);
    expect(browser(3)).toBe(false);

    const desktop = (spaceId: number) =>
      machineRpcRequestSchema.safeParse({
        type: "rpc_request",
        id: "desktop_test",
        method: "desktop.open",
        params: { viewId: "view_test", spaceId, mode: "observe" },
      }).success;
    expect(desktop(1)).toBe(true);
    expect(desktop(2)).toBe(false);
  });
  it("rejects pruned non-goal RPC methods and enforces install_sh_path enum on pairing", () => {
    for (const removed of [
      "process.start",
      "process.get",
      "process.wait",
      "process.cancel",
      "process.list",
      "transfer.put",
    ]) {
      expect(machineCapabilityMethodSchema.safeParse(removed).success).toBe(false);
      expect(
        machineRpcRequestSchema.safeParse({
          type: "rpc_request",
          id: "removed_test",
          method: removed,
          params: {},
        }).success,
      ).toBe(false);
    }
    expect(
      machinePairingSchema.shape.install_sh_path.safeParse("/api/machine/install-linux.sh").success,
    ).toBe(true);
    expect(
      machinePairingSchema.shape.install_sh_path.safeParse("/api/machine/evil.sh").success,
    ).toBe(false);
  });
});
