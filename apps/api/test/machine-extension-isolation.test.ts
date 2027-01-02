import { env, reset, runInDurableObject } from "cloudflare:test";
import {
  machineInstallationSchema,
  machineRpcRequestSchema,
  type Approval,
  type MachineRpcMethod,
  type MachineRpcRequest,
} from "@shiguang/shared";
import { expect, it } from "vitest";
import { taskMachine, isMachineOnlineForTask } from "../src/agent/machine-policy";
import { createShiguangExtensions, type ShiguangHost } from "../src/agent/pi-extension";
import { getHub } from "../src/durable/user-hub";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import type { Env } from "../src/env";

it("registers only task-facing device tools in the Machine extension", () => {
  const extensions = createShiguangExtensions({} as ShiguangHost);
  const machine = extensions.find((extension) => extension.name === "shiguang.machine");
  expect(machine?.tools?.map((tool) => tool.name)).toEqual([
    "device_list",
    "machine_list",
    "machine_read",
    "machine_write",
    "machine_exec",
    "machine_browser",
  ]);
});

const capabilities = ["read", "write", "exec", "read_artifact_bytes"] as const;
const results = {
  read: { path: "note.md", content: "hello", encoding: "utf8", sizeBytes: 5, truncated: false },
  write: { path: "note.md", bytesWritten: 5 },
  exec: {
    exitCode: 0,
    signal: null,
    stdout: "ok",
    stderr: "",
    durationMs: 1,
    timedOut: false,
    truncated: false,
  },
  read_artifact_bytes: {
    path: "note.md",
    filename: "note.md",
    mimeType: "text/markdown",
    sizeBytes: 5,
    // SHA-256 of the five UTF-8 bytes in `hello`.
    sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    contentBase64: "aGVsbG8=",
  },
};

async function machineFixture() {
  await reset();
  const bindings = env as unknown as Env;
  const cookie = `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
  const hub = () => getHub(bindings);
  const request = (path: string, body?: unknown) =>
    app.request(
      path,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      bindings,
    );
  const pair = async (name: string) => {
    const installation = machineInstallationSchema.parse(
      await (
        await request("/api/settings/capabilities/machines/installations", { role: "server" })
      ).json(),
    );
    const { node_id: id, token } = await (
      await request("/api/machine/pair", {
        pairing_code: installation.pairing_code,
        hostname: name,
      })
    ).json<{ node_id: string; token: string }>();
    const received: MachineRpcRequest[] = [];
    const connect = async (methods: readonly MachineRpcMethod[] = capabilities, reply = true) => {
      const upgrade = await app.request(
        "/api/machine/ws",
        { headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" } },
        bindings,
      );
      const ws = upgrade.webSocket!;
      ws.accept();
      ws.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data)) as { type: string };
        if (message.type !== "rpc_request") return;
        const frame = machineRpcRequestSchema.parse(message);
        received.push(frame);
        if (!reply || !(frame.method in results)) return;
        ws.send(
          JSON.stringify({
            type: "rpc_response",
            id: frame.id,
            method: frame.method,
            ok: true,
            result: results[frame.method as keyof typeof results],
          }),
        );
      });
      ws.send(
        JSON.stringify({
          type: "hello",
          protocolVersion: 2,
          hostname: name,
          platform: "linux",
          nodeVersion: "dev",
          workspace: `/workspace/${name}`,
          capabilities: methods,
        }),
      );
      await expect
        .poll(async () => (await hub().listMachineNodes()).find((node) => node.id === id))
        .toMatchObject({ status: "online", capabilities: methods });
      return ws;
    };
    return { id, received, connect };
  };
  const start = async (authorizedMachineId: string, tools: { tool: string; args: object }[]) => {
    const response = await request("/api/tasks", {
      kind: "one_off",
      authorized_machine_id: authorizedMachineId,
      title: "Machine isolation",
      effort: "high",
      prompt: `[mock]${JSON.stringify({ tools, report: { kind: "success", summary: "done", user_facing_message: "done" } })}`,
    });
    expect(response.status).toBe(201);
    return (await response.json<{ id: string }>()).id;
  };
  const done = (id: string) =>
    expect
      .poll(
        async () => {
          const response = await request(`/api/tasks/${id}`);
          return (await response.json<{ task: { status: string } }>()).task.status;
        },
        { timeout: 8000 },
      )
      .toBe("done");
  const approvalFor = async (id: string) => {
    const pending = async () =>
      (
        await (await request("/api/approvals?status=pending")).json<{ items: Approval[] }>()
      ).items.find((approval) => approval.task_id === id);
    await expect.poll(pending, { timeout: 5000 }).toBeDefined();
    return (await pending())!;
  };
  const restart = async () => {
    await expect(
      runInDurableObject(hub(), (_instance, state) => {
        state.abort("machine isolation test restart");
      }),
    ).rejects.toThrow("machine isolation test restart");
  };
  return { pair, start, done, approvalFor, request, hub, restart };
}

const read = (node_id?: string) => ({ tool: "machine_read", args: { node_id, path: "note.md" } });
const write = (node_id?: string) => ({
  tool: "machine_write",
  args: { node_id, path: "note.md", content: "hello" },
});
const exec = (node_id?: string) => ({
  tool: "machine_exec",
  args: { node_id, command: "systemctl restart demo" },
});
const pull = (source_machine_id: string) => ({
  tool: "publish_artifact",
  args: {
    source_machine_id,
    source_machine_path: "note.md",
    type: "document",
    title: "Machine delivery",
  },
});
const all = (id: string) => [read(id), write(id), exec(id), pull(id)];

it("dispatches the four operations only to the authorized server receiver", async () => {
  const fixture = await machineFixture();
  const a = await fixture.pair("server-a");
  const b = await fixture.pair("server-b");
  const aSocket = await a.connect();
  const bSocket = await b.connect();
  await fixture.hub().patchMachineNode(a.id, { trust_mode: "autonomous" });
  await fixture.done(await fixture.start(a.id, [...all(b.id), ...all(a.id)]));
  expect(a.received.map((frame) => frame.method)).toEqual(capabilities);
  expect(b.received).toEqual([]);
  aSocket.close();
  bSocket.close();
}, 20_000);

it.each(["role", "capability", "offline", "restart"] as const)(
  "rechecks persisted authorization on approval resume after %s change",
  async (change) => {
    const fixture = await machineFixture();
    const a = await fixture.pair("server-a");
    const b = await fixture.pair("server-b");
    let aSocket = await a.connect();
    let bSocket = await b.connect();
    const task = await fixture.start(a.id, [exec(), ...all(b.id)]);
    const approval = await fixture.approvalFor(task);
    expect(approval).toMatchObject({ tool_name: "machine_exec", payload: { node_id: a.id } });
    expect(a.received).toEqual([]);
    expect(b.received).toEqual([]);

    if (change === "restart") {
      await fixture.restart();
      aSocket = await a.connect();
      bSocket = await b.connect();
    } else if (change === "role") {
      await fixture.hub().patchMachineNode(a.id, { role: "primary" });
    } else if (change === "capability") {
      aSocket = await a.connect(["read"]);
    } else {
      aSocket.close();
      await expect
        .poll(
          async () =>
            (await fixture.hub().listMachineNodes()).find((node) => node.id === a.id)?.status,
        )
        .toBe("offline");
      await fixture.hub().patchMachineNode(b.id, { role: "primary" });
    }

    expect(
      (await fixture.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" }))
        .status,
    ).toBe(202);
    await fixture.done(task);
    expect(a.received.map((frame) => frame.method)).toEqual(change === "restart" ? ["exec"] : []);
    expect(b.received).toEqual([]);
    aSocket.close();
    bSocket.close();
  },
  20_000,
);

it.each([write(), exec()])(
  "never replays an interrupted $tool",
  async (operation) => {
    const fixture = await machineFixture();
    const a = await fixture.pair("server-a");
    const b = await fixture.pair("server-b");
    await a.connect(capabilities, false);
    await b.connect();
    await fixture.hub().patchMachineNode(a.id, { trust_mode: "autonomous" });
    const task = await fixture.start(a.id, [operation, ...all(b.id)]);
    await expect
      .poll(() => a.received.map((frame) => frame.method))
      .toEqual([operation.tool.slice("machine_".length)]);
    await fixture.restart();
    const aSocket = await a.connect();
    const bSocket = await b.connect();
    await fixture.done(task);
    expect(a.received).toHaveLength(1);
    expect(b.received).toEqual([]);
    aSocket.close();
    bSocket.close();
  },
  20_000,
);

it("does not interpret a missing task grant as owner routing to Home", async () => {
  const fixture = await machineFixture();
  const home = await fixture.pair("home");
  await fixture.hub().patchMachineNode(home.id, { role: "primary" });
  const socket = await home.connect();
  const nodes = await fixture.hub().listMachineNodes();
  expect(isMachineOnlineForTask(nodes, null)).toBe(false);
  expect(() => taskMachine(nodes, "", undefined, "read", "primary")).toThrow();
  expect(() => taskMachine(nodes, home.id, undefined, "read", null)).toThrow();
  expect(home.received).toEqual([]);
  socket.close();
});
