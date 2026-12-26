import { expect, it } from "vitest";
import {
  MACHINE_V1_METHODS,
  machineHelloSchema,
  machineRpcRequestSchema,
  machineRpcSuccessResponseSchema,
} from "../../../packages/shared/src/machine.js";
import samples from "../go/testdata/protocol_p1.json" with { type: "json" };

it("validates the Go P1 hello and all five successful RPC exchanges against the shared schemas", () => {
  const methods = ["browser", "browser.view", "desktop.open", "view.release", "maintenance"];
  const hello = machineHelloSchema.parse(samples.hello);
  expect(hello).toMatchObject({ protocolVersion: 2, platform: "linux", autoUpdate: true });
  expect(hello.capabilities).toEqual([...MACHINE_V1_METHODS, ...methods]);
  expect(samples.requests.map((frame) => frame.method)).toEqual(methods);
  expect(samples.responses).toHaveLength(methods.length);
  for (const [i, frame] of samples.requests.entries()) {
    const request = machineRpcRequestSchema.parse(frame);
    const response = machineRpcSuccessResponseSchema.parse(samples.responses[i]);
    expect(response).toMatchObject({ id: request.id, method: request.method, ok: true });
  }
});
