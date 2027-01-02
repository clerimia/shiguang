import type { MachineNode } from "@shiguang/shared";
import { describe, expect, it } from "vitest";
import { taskBrowser, taskMachine } from "../src/agent/machine-target";
import { selectMachine } from "../src/durable/machine-runtime";

const node = (id: string, role: MachineNode["role"] = "primary"): MachineNode => ({
  id,
  name: id,
  role,
  enabled: true,
  trust_mode: role === "primary" ? "autonomous" : "confirm_high_risk",
  status: "online",
  capabilities: ["list", "read", "write", "exec", "browser", "view.release", "read_artifact_bytes"],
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
});

describe("pinned machine target", () => {
  it("keeps owner routing distinct from a run without a grant, even if Home appears later", () => {
    const home = node("home");
    const server = node("server", "server");
    const nodes = [server, home];
    expect(selectMachine(nodes, "read", server.id)).toBe(server.id);
    expect(selectMachine(nodes, "read")).toBe(home.id);
    for (const id of [undefined, server.id, home.id]) {
      expect(() => selectMachine(nodes, "read", id, null)).toThrow();
      expect(() => taskMachine(nodes, null, id, "read")).toThrow();
    }
  });

  it("rechecks the run's ID, role and live capabilities at RPC dispatch", () => {
    const a = node("A", "server");
    const b = node("B", "server");
    for (const method of [
      "list",
      "read",
      "write",
      "exec",
      "browser",
      "read_artifact_bytes",
    ] as const) {
      expect(selectMachine([a, b], method, undefined, a.id, "server")).toBe(a.id);
      expect(() => selectMachine([a, b], method, b.id, a.id, "server")).toThrow();
      expect(() => selectMachine([a, b], method, a.id, a.id, "primary")).toThrow();
      expect(() => taskMachine([a, b], a.id, b.id, method, "server")).toThrow();
      expect(() => taskMachine([a, b], a.id, undefined, method, "primary")).toThrow();
    }
    for (const changed of [
      node(a.id, "primary"),
      { ...a, enabled: false },
      { ...a, status: "offline" as const },
      { ...a, capabilities: [] },
    ]) {
      expect(() => selectMachine([changed, b], "browser", a.id, a.id, "server")).toThrow();
      expect(() => taskBrowser([changed, b], a.id, { action: "snapshot" }, "server")).toThrow();
    }
    expect(taskBrowser([a, b], a.id, { action: "handoff" }, "server").approval).toMatchObject({
      payload: { node_id: a.id },
    });
  });

  it("fails closed for every read, write, exec, browser, and delivery method", () => {
    const a = node("A");
    const b = node("B", "server");
    for (const method of ["list", "read", "write", "exec", "read_artifact_bytes"] as const) {
      expect(() => taskMachine([a, b], a.id, b.id, method)).toThrow();
    }
    expect(() => taskMachine([a, b], a.id, undefined, "read", "server")).toThrow();
    expect(() => taskBrowser([a, b], a.id, { node_id: b.id, action: "snapshot" })).toThrow();
    expect(() => taskBrowser([a, b], a.id, { node_id: b.id, action: "handoff" })).toThrow();
    expect(taskMachine([a, b], a.id, undefined, "exec")).toBe(a);
  });
});
