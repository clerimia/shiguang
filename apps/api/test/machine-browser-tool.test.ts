import { env, reset } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  chatHistoryResponseSchema,
  machineBrowserResultSchema,
  machineInstallationSchema,
  machineRpcRequestSchema,
  type Approval,
  taskDetailSchema,
  type MachineRpcRequest,
} from "@shiguang/shared";
import { expect, it, onTestFinished } from "vitest";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import { createShiguangExtension, toolsForSet, type ShiguangHost } from "../src/agent/pi-extension";

it("only offers the non-replayable browser tool to tasks with online machines", () => {
  const tools = createShiguangExtension({} as ShiguangHost).tools ?? [];
  const browser = { name: "machine_browser" };
  expect(toolsForSet("task", tools)).toContainEqual(
    expect.objectContaining({ ...browser, replay: "unsafe" }),
  );
  for (const profile of ["channel_root", "dreaming"] as const) {
    expect(toolsForSet(profile, tools)).not.toContainEqual(expect.objectContaining(browser));
  }
  expect(toolsForSet("task", tools, { machineOnline: false })).not.toContainEqual(
    expect.objectContaining(browser),
  );
});

async function browserMachine(
  role: "server" | "primary",
  capabilities = ["browser", "browser.view", "view.release"],
) {
  await reset();
  const bindings = env as unknown as Env;
  const cookie = `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
  const request = (path: string, body?: unknown) =>
    app.request(
      path,
      {
        method: body ? "POST" : "GET",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      bindings,
    );
  const session = machineInstallationSchema.parse(
    await (await request("/api/settings/capabilities/machines/installations", { role })).json(),
  );
  const { node_id, token } = await (
    await request("/api/machine/pair", {
      pairing_code: session.pairing_code,
      hostname: "browser-test",
    })
  ).json<{ node_id: string; token: string }>();
  const upgrade = await app.request(
    "/api/machine/ws",
    {
      headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" },
    },
    bindings,
  );
  const ws = upgrade.webSocket!;
  ws.accept();
  onTestFinished(() => ws.close());
  const calls: MachineRpcRequest[] = [];
  let held = false;
  ws.addEventListener("message", ({ data }) => {
    const rpc = machineRpcRequestSchema.parse(JSON.parse(String(data)));
    calls.push(rpc);
    if (rpc.method !== "browser") throw new Error(`Unexpected RPC ${rpc.method}`);
    const response = { type: "rpc_response", id: rpc.id, method: rpc.method };
    if (held && rpc.params.action !== "list") {
      ws.send(
        JSON.stringify({
          ...response,
          ok: false,
          error: {
            code: "PERMISSION_DENIED",
            message: "user controls this device; explicit view.release required",
          },
        }),
      );
      return;
    }
    if (rpc.params.action === "handoff") held = true;
    const ownership = held ? "user" : "agent";
    const result =
      rpc.params.action === "list"
        ? { text: ownership, spaces: [{ id: 1, name: "work-space", ownership }] }
        : { text: held ? "user" : "private page text" };
    ws.send(JSON.stringify({ ...response, ok: true, result }));
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      hostname: "browser-test",
      platform: "linux",
      nodeVersion: "dev",
      workspace: "/workspace",
      capabilities,
    }),
  );
  const hub = getHub(bindings);
  await expect.poll(async () => (await hub.listMachineNodes())[0]?.status).toBe("online");
  const start = async (...steps: Record<string, unknown>[]) => {
    const directive = {
      tools: steps.map((args) => ({ tool: "machine_browser", args })),
      report: { kind: "success", summary: "完成测试", user_facing_message: "测试完成" },
    };
    const response = await request("/api/tasks", {
      kind: "one_off",
      ...(role === "server" ? { authorized_machine_id: node_id } : {}),
      title: "浏览器操作",
      source_artifact_refs: [],
      prompt: `[mock]${JSON.stringify(directive)}`,
    });
    expect(response.status).toBe(201);
    const { id } = await response.json<{ id: string }>();
    return () =>
      expect
        .poll(
          async () => {
            const detail = taskDetailSchema.parse(await (await request(`/api/tasks/${id}`)).json());
            return detail.task.status;
          },
          { timeout: 5000 },
        )
        .toBe("done");
  };
  const pending = async () =>
    (await (await request("/api/approvals?status=pending")).json<{ items: Approval[] }>()).items[0];
  const resolve = async (id: string, decision: "approve" | "reject") => {
    expect((await request(`/api/approvals/${id}/resolve`, { decision })).status).toBe(202);
  };
  return { node_id, calls, start, pending, resolve, hub, request };
}

it("does not dispatch a model-requested browser call in the main chat even with Home online", async () => {
  const { node_id, calls, request } = await browserMachine("primary");
  const directive = {
    tool: "machine_browser",
    args: { node_id, action: "open" },
    report: { kind: "success", summary: "聊天测试", user_facing_message: "聊天测试完成" },
  };
  expect(
    (
      await request("/api/chat/send", {
        channel: "web",
        text: `[mock]${JSON.stringify(directive)}`,
        artifact_ids: [node_id],
      })
    ).status,
  ).toBe(400);
  expect(calls).toEqual([]);
  expect(
    (
      await request("/api/chat/send", {
        channel: "web",
        text: `[mock]${JSON.stringify(directive)}`,
      })
    ).status,
  ).toBe(202);
  await expect
    .poll(
      async () =>
        chatHistoryResponseSchema
          .parse(await (await request("/api/chat/history")).json())
          .messages.flatMap((m) => m.parts),
      { timeout: 5000 },
    )
    .toContainEqual(expect.objectContaining({ type: "text", text: "聊天测试完成" }));
  expect(calls).toEqual([]);
}, 10000);

it("identifies the device and directs the user to release it after handoff, listing or a locked RPC", async () => {
  const { node_id, hub, calls } = await browserMachine("primary");
  const host: Pick<ShiguangHost, "machineNodes" | "machineBrowser"> = {
    machineNodes: () => hub.listMachineNodes(),
    machineBrowser: async (id, input) =>
      machineBrowserResultSchema.parse(await hub.callMachineRpc("browser", input, 35_000, id)),
  };
  const tools = createShiguangExtension(host as ShiguangHost).tools!;
  const tool = toolsForSet("task", tools).find((t) => t.name === "machine_browser")!;
  const api = {
    memo: async () => undefined,
    snapshot: async () => ({ kind: "task", homeId: node_id, machineRole: "primary" }),
  } as unknown as ToolExecutionApi;
  for (const action of ["handoff", "list", "snapshot"]) {
    const result = await tool.execute({ action }, api, BACKGROUND_CONTEXT);
    expect(result).toMatchObject({
      output: [{ text: expect.stringContaining(`browser-test (${node_id})`) }],
    });
    expect(result).toMatchObject({ output: [{ text: expect.stringMatching(/设备.*交还/) }] });
    if (action === "list")
      expect(result).toMatchObject({ output: [{ text: expect.stringContaining("work-space") }] });
    if (action === "snapshot") expect(result).toMatchObject({ isError: true });
  }
  expect(calls.map((call) => call.params)).toEqual([
    { action: "handoff", spaceId: 1 },
    { action: "list", spaceId: 1 },
    { action: "snapshot", spaceId: 1 },
  ]);
});

it("rejects browser handoff when view.release is unavailable", async () => {
  const { node_id, hub, calls } = await browserMachine("primary", ["browser", "browser.view"]);
  const host: Pick<ShiguangHost, "machineNodes" | "machineBrowser"> = {
    machineNodes: () => hub.listMachineNodes(),
    machineBrowser: async (id, input) =>
      machineBrowserResultSchema.parse(await hub.callMachineRpc("browser", input, 35_000, id)),
  };
  const tools = createShiguangExtension(host as ShiguangHost).tools!;
  const tool = toolsForSet("task", tools).find((t) => t.name === "machine_browser")!;
  const api = {
    memo: async () => undefined,
    snapshot: async () => ({ kind: "task", homeId: node_id, machineRole: "primary" }),
  } as unknown as ToolExecutionApi;

  const result = await tool.execute({ action: "handoff" }, api, BACKGROUND_CONTEXT);
  expect(result).toMatchObject({ isError: true });
  expect(calls).toEqual([]);
});

it("runs browser changes on the pinned autonomous Home without adding control fields", async () => {
  const { calls, start, pending } = await browserMachine("primary");
  const inputs = [
    { action: "open", spaceId: 2, name: "test", url: "https://example.org/" },
    { action: "fill", spaceId: 2, ref: "e1", text: "" },
    { action: "click", spaceId: 2, ref: "e2" },
    { action: "close", spaceId: 2 },
  ];
  const done = await start(...inputs);
  await done();
  expect(calls.map((call) => call.params)).toEqual(inputs);
  expect(await pending()).toBeUndefined();
}, 10000);

it("rejects takeover overrides, invalid spaces and invalid browser inputs before RPC even on Home", async () => {
  const { calls, start } = await browserMachine("primary");
  for (const steps of [
    [
      { action: "resume" },
      { action: "snapshot", userControl: true },
      { action: "list", spaceId: 3 },
    ],
    [
      { action: "navigate", url: "file:///etc/hosts" },
      { action: "open", url: "https://user@example.org" },
      { action: "open", url: "http://127.0.0.1/" },
    ],
    [
      { action: "open", url: "https:example.org" },
      { action: "click" },
      { action: "fill", ref: "e1" },
    ],
  ]) {
    const done = await start(...steps);
    await done();
  }
  expect(calls).toEqual([]);
}, 15000);

it.each([
  { action: "navigate", url: "https://example.org/review-private-url" },
  { action: "fill", ref: "review-private-ref", text: "review-private-text" },
])(
  "keeps actual browser $action values out of API, Inspector and WS cards",
  async (input) => {
    const { node_id, calls, start, pending, resolve, request } = await browserMachine("server");
    const bindings = env as unknown as Env;
    const cookie = `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
    const upgrade = await app.request(
      "/ws",
      { headers: { cookie, Upgrade: "websocket" } },
      bindings,
    );
    const socket = upgrade.webSocket!;
    socket.accept();
    onTestFinished(() => socket.close());
    const frames: string[] = [];
    socket.addEventListener("message", (event) => frames.push(String(event.data)));
    const done = await start({ node_id, ...input });
    await expect
      .poll(pending)
      .toMatchObject({ tool_name: "machine_browser", payload: { action: input.action } });
    const approval = (await pending())!;
    await expect.poll(() => frames.join("\n")).toContain(approval.id);
    const detail = await (await request(`/api/approvals/${approval.id}`)).text();
    const inspector = await (await request("/api/inspector/overview")).text();
    for (const output of [JSON.stringify(approval), detail, inspector, frames.join("\n")]) {
      expect(output).toContain(approval.id);
      expect(output).not.toContain("review-private-");
      expect(output).not.toContain("_scope_digest");
    }
    await resolve(approval.id, "reject");
    await done();
    expect(calls).toEqual([]);
  },
  15000,
);

it("reads without approval, then sends an approved navigation exactly once to the chosen server", async () => {
  const { node_id, calls, start, pending, resolve, request } = await browserMachine("server");
  const url = "https://example.org/secret-login?code=secret-code#secret-fragment";
  const done = await start(
    { node_id, action: "list" },
    { node_id, action: "snapshot", spaceId: 2 },
    { node_id, action: "navigate", url },
  );
  await expect.poll(pending, { timeout: 5000 }).toMatchObject({
    tool_name: "machine_browser",
    payload: { node_id, action: "navigate", spaceId: 1 },
  });
  const approval = (await pending())!;
  expect(JSON.stringify(approval)).not.toContain("secret-");
  expect(calls.map((call) => call.params)).toEqual([
    { action: "list", spaceId: 1 },
    { action: "snapshot", spaceId: 2 },
  ]);
  await resolve(approval.id, "approve");
  await done();
  expect(calls).toHaveLength(3);
  expect(calls[2]?.method).toBe("browser");
  expect(calls[2]?.params).toEqual({ action: "navigate", spaceId: 1, url });
  const approved = (
    await (await request("/api/approvals?status=approved")).json<{ items: Approval[] }>()
  ).items[0];
  expect(approved?.execution_result).toEqual({ ok: true });
  expect(JSON.stringify(approved)).not.toMatch(/secret-|private page text/);
}, 15000);

it("keeps fill data out of approval and honors rejection even after a trust change", async () => {
  const { node_id, calls, start, pending, resolve, hub } = await browserMachine("server");
  const done = await start({
    node_id,
    action: "fill",
    spaceId: 2,
    ref: "secret-ref",
    text: "secret-input",
  });
  await expect.poll(pending, { timeout: 5000 }).toMatchObject({
    tool_name: "machine_browser",
    risk_level: "high",
    editable_fields: [],
    payload: { node_id, name: "browser-test", action: "fill", spaceId: 2 },
  });
  const approval = (await pending())!;
  expect(JSON.stringify(approval)).not.toContain("secret-");
  expect(calls).toEqual([]);
  await hub.patchMachineNode(node_id, { trust_mode: "autonomous" });
  await resolve(approval.id, "reject");
  await done();
  expect(calls).toEqual([]);
}, 15000);
