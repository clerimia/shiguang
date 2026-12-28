import { env, reset } from "cloudflare:test";
import { expect, it } from "vitest";
import { machineInstallationSchema, type Approval } from "@shiguang/shared";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

it.each(["trust", "disconnect"])(
  "respects rejection before RPC after a Server %s change",
  async (change) => {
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
    const path = "/api/settings/capabilities/machines";
    const session = machineInstallationSchema.parse(
      await (await request(`${path}/installations`, { role: "server" })).json(),
    );
    const { node_id, token } = await (
      await request("/api/machine/pair", {
        pairing_code: session.pairing_code,
        hostname: "test-server",
      })
    ).json<{ node_id: string; token: string }>();
    const upgrade = await app.request(
      "/api/machine/ws",
      { headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" } },
      bindings,
    );
    const ws = upgrade.webSocket!;
    ws.accept();
    const frames: string[] = [];
    ws.addEventListener("message", (event) => frames.push(String(event.data)));
    ws.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 2,
        hostname: "test-server",
        platform: "linux",
        nodeVersion: "dev",
        workspace: "/workspace",
        capabilities: ["exec"],
      }),
    );
    const hub = getHub(bindings);
    await expect.poll(async () => (await hub.listMachineNodes())[0]?.status).toBe("online");
    const directive = {
      tool: "machine_exec",
      args: { node_id, command: "systemctl restart demo" },
      report: { kind: "success", summary: "完成测试", user_facing_message: "测试完成" },
    };
    const task = await request("/api/tasks", {
      kind: "one_off",
      authorized_machine_id: node_id,
      title: "检查权限",
      prompt: `[mock]${JSON.stringify(directive)}`,
    });
    expect(task.status).toBe(201);
    const { id } = await task.json<{ id: string }>();
    const pending = async () =>
      (await (await request("/api/approvals?status=pending")).json<{ items: Approval[] }>())
        .items[0];
    await expect
      .poll(pending, { timeout: 5000 })
      .toMatchObject({ tool_name: "machine_exec", risk_level: "critical", payload: { node_id } });
    expect(frames).toEqual([]);
    const approval = await pending();
    await hub.patchMachineNode(
      node_id,
      change === "trust" ? { trust_mode: "autonomous" } : { enabled: false },
    );
    expect(
      (await request(`/api/approvals/${approval!.id}/resolve`, { decision: "reject" })).status,
    ).toBe(202);
    await expect
      .poll(
        async () =>
          (await (await request(`/api/tasks/${id}`)).json<{ task: { status: string } }>()).task
            .status,
        { timeout: 5000 },
      )
      .toBe("done");
    expect(frames).toEqual([]);
    ws.close();
  },
  15000,
);

async function approvalMachine(method: "exec" | "write", role: "server" | "primary" = "server") {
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
  const path = "/api/settings/capabilities/machines";
  const session = machineInstallationSchema.parse(
    await (await request(`${path}/installations`, { role })).json(),
  );
  const { node_id, token } = await (
    await request("/api/machine/pair", {
      pairing_code: session.pairing_code,
      hostname: `approval-${method}`,
    })
  ).json<{ node_id: string; token: string }>();
  const upgrade = await app.request(
    "/api/machine/ws",
    { headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" } },
    bindings,
  );
  const ws = upgrade.webSocket!;
  ws.accept();
  const frames: Record<string, unknown>[] = [];
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    frames.push(frame);
    if (frame.type !== "rpc_request") return;
    const result =
      method === "exec"
        ? {
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
            durationMs: 1,
            timedOut: false,
            truncated: false,
          }
        : { path: "deploy.sh", bytesWritten: 5 };
    ws.send(
      JSON.stringify({
        type: "rpc_response",
        id: frame.id,
        method: frame.method,
        ok: true,
        result,
      }),
    );
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      hostname: `approval-${method}`,
      platform: "linux",
      nodeVersion: "dev",
      workspace: "/workspace",
      capabilities: [method],
    }),
  );
  const hub = getHub(bindings);
  await expect.poll(async () => (await hub.listMachineNodes())[0]?.status).toBe("online");
  if (role === "primary") await hub.patchMachineNode(node_id, { trust_mode: "confirm_high_risk" });
  const args =
    method === "exec"
      ? { node_id, command: "systemctl restart demo" }
      : { node_id, path: "deploy.sh", content: "hello" };
  const directive = {
    tool: method === "exec" ? "machine_exec" : "machine_write",
    args,
    report: { kind: "success", summary: "完成测试", user_facing_message: "测试完成" },
  };
  const task = await request("/api/tasks", {
    kind: "one_off",
    ...(role === "server" ? { authorized_machine_id: node_id } : {}),
    title: "审批测试",
    prompt: `[mock]${JSON.stringify(directive)}`,
  });
  expect(task.status).toBe(201);
  const { id } = await task.json<{ id: string }>();
  const pending = async () =>
    (await (await request("/api/approvals?status=pending")).json<{ items: Approval[] }>()).items[0];
  await expect.poll(pending, { timeout: 5000 }).toMatchObject({
    tool_name: method === "exec" ? "machine_exec" : "machine_write",
    payload: { node_id },
  });
  const approval = (await pending())!;
  const resolve = (body: unknown) => request(`/api/approvals/${approval.id}/resolve`, body);
  const done = () =>
    expect
      .poll(
        async () =>
          (await (await request(`/api/tasks/${id}`)).json<{ task: { status: string } }>()).task
            .status,
        { timeout: 5000 },
      )
      .toBe("done");
  return { ws, frames, pending, resolve, done, hub, node_id };
}

it.each(["primary", "server"] as const)(
  "does not dispatch an approved operation after the original %s changed role",
  async (role) => {
    const { ws, frames, resolve, done, hub, node_id } = await approvalMachine("exec", role);
    await hub.patchMachineNode(node_id, { role: role === "primary" ? "server" : "primary" });
    expect((await resolve({ decision: "approve" })).status).toBe(202);
    await done();
    expect(frames).toEqual([]);
    ws.close();
  },
  15000,
);

it("keeps a machine approval pending when edited params are not editable", async () => {
  const { ws, frames, pending, resolve, done } = await approvalMachine("exec");
  expect((await resolve({ decision: "approve", artifact_ids: ["unexpected"] })).status).toBe(400);
  expect((await pending())?.status).toBe("pending");
  expect(frames).toEqual([]);
  expect(
    (await resolve({ decision: "approve", edited_params: { command: "echo changed" } })).status,
  ).toBe(400);
  expect((await pending())?.status).toBe("pending");
  expect(frames).toEqual([]);

  expect((await resolve({ decision: "approve" })).status).toBe(202);
  await done();
  expect(frames).toHaveLength(1);
  expect(frames[0]?.method).toBe("exec");
  ws.close();
}, 15000);

it("approves machine_write without editable params and executes it once", async () => {
  const { ws, frames, resolve, done } = await approvalMachine("write");
  expect((await resolve({ decision: "approve" })).status).toBe(202);
  await done();
  expect(frames).toHaveLength(1);
  expect(frames[0]?.method).toBe("write");
  expect(frames[0]?.params).toMatchObject({ path: "deploy.sh", content: "hello" });
  ws.close();
}, 15000);
