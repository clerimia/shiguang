import { describe, expect, it } from "vitest";
import samples from "../../../apps/machine/go/testdata/protocol.json";
import {
  MACHINE_V1_METHODS,
  machineHelloSchema,
  machineRpcRequestSchema,
  machineRpcResponseSchema,
} from "./machine";
import {
  machineInstallationCreateSchema,
  machineInstallationProgressSchema,
  machineInstallationStatusSchema,
} from "./contracts";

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
});
