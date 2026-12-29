import { env, reset, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { machineInstallationSchema, type Approval, type MachineRpcRequest } from "@shiguang/shared";
import type { SqliteDatabase } from "../src/durable/sqlite";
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

describe("approval atomicity and lifecycle (V-02)", () => {
  const execResult = {
    exitCode: 0,
    signal: null,
    stdout: "ok",
    stderr: "",
    durationMs: 1,
    timedOut: false,
    truncated: false,
  };

  async function setupApprovalWorld() {
    await reset();
    const bindings = env as unknown as Env;
    const cookie = `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
    const hub = () => getHub(bindings);
    const request = (path: string, body?: unknown, method?: string) =>
      app.request(
        path,
        {
          method: method ?? (body !== undefined ? "POST" : "GET"),
          headers: { cookie, "content-type": "application/json" },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
        bindings,
      );
    const pair = async (name: string, role: "server" | "primary" = "server") => {
      const session = machineInstallationSchema.parse(
        await (await request("/api/settings/capabilities/machines/installations", { role })).json(),
      );
      const { node_id, token } = await (
        await request("/api/machine/pair", {
          pairing_code: session.pairing_code,
          hostname: name,
        })
      ).json<{ node_id: string; token: string }>();
      const frames: MachineRpcRequest[] = [];
      const connect = async () => {
        const upgrade = await app.request(
          "/api/machine/ws",
          { headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" } },
          bindings,
        );
        const ws = upgrade.webSocket!;
        ws.accept();
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as MachineRpcRequest & { type: string };
          if (frame.type !== "rpc_request") return;
          frames.push(frame);
          ws.send(
            JSON.stringify({
              type: "rpc_response",
              id: frame.id,
              method: frame.method,
              ok: true,
              result: execResult,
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
            capabilities: ["exec", "write"],
          }),
        );
        await expect
          .poll(async () => (await hub().listMachineNodes()).find((n) => n.id === node_id)?.status)
          .toBe("online");
        return ws;
      };
      return { id: node_id, frames, connect };
    };
    const startExecTask = async (
      nodeId: string,
      options?: { omitAuthorized?: boolean },
    ): Promise<string> => {
      const directive = {
        tool: "machine_exec",
        args: { node_id: nodeId, command: "systemctl restart demo" },
        report: { kind: "success", summary: "完成测试", user_facing_message: "测试完成" },
      };
      const res = await request("/api/tasks", {
        kind: "one_off",
        ...(options?.omitAuthorized ? {} : { authorized_machine_id: nodeId }),
        title: "原子性验证",
        prompt: `[mock]${JSON.stringify(directive)}`,
      });
      expect(res.status).toBe(201);
      return (await res.json<{ id: string }>()).id;
    };
    const waitPending = async (taskId: string) => {
      const find = async () =>
        (
          await (await request("/api/approvals?status=pending")).json<{ items: Approval[] }>()
        ).items.find((item) => item.task_id === taskId);
      await expect.poll(find, { timeout: 5000 }).toBeDefined();
      return (await find())!;
    };
    const waitDone = (taskId: string) =>
      expect
        .poll(
          async () =>
            (await (await request(`/api/tasks/${taskId}`)).json<{ task: { status: string } }>())
              .task.status,
          { timeout: 5000 },
        )
        .toBe("done");
    const runAlarm = () =>
      runInDurableObject(hub(), (instance) =>
        (instance as unknown as { alarm: () => Promise<void> }).alarm(),
      );
    const restart = async () => {
      await expect(
        runInDurableObject(hub(), (_instance, state) => {
          state.abort("v02 approval test restart");
        }),
      ).rejects.toThrow("v02 approval test restart");
    };
    const readApprovalSnapshot = (approvalId: string, taskId: string) =>
      runInDurableObject(hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        const approval = await db.get<Record<string, unknown>>(
          `SELECT id, task_id, run_id, authorized_machine_id, tool_name, status,
                  params_json, editable_fields_json, execution_result_json, expires_at, resolved_at
             FROM approvals WHERE id = ?`,
          approvalId,
        );
        const run = await db.get<Record<string, unknown>>(
          `SELECT id, status, authorized_machine_id, authorized_machine_role
             FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`,
          taskId,
        );
        const cards = await db.all<{ target_channel: string; run_answer_id: string | null }>(
          `SELECT target_channel, run_answer_id FROM outbox WHERE run_answer_id IN (?, ?)`,
          `approval:${approvalId}`,
          `approval:${approvalId}:chat`,
        );
        return { approval, run, cards };
      });
    return {
      hub,
      request,
      pair,
      startExecTask,
      waitPending,
      waitDone,
      runAlarm,
      restart,
      readApprovalSnapshot,
    };
  }

  it("records binding snapshot, dual outbox cards, and executes once across concurrent duplicate confirms", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const b = await f.pair("server-b");
    const wsA = await a.connect();
    const wsB = await b.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    const before = await f.readApprovalSnapshot(approval.id, taskId);
    expect(before.approval).toMatchObject({
      task_id: taskId,
      run_id: approval.run_id,
      authorized_machine_id: a.id,
      tool_name: "machine_exec",
      status: "pending",
      editable_fields_json: "[]",
      execution_result_json: null,
      resolved_at: null,
    });
    expect(JSON.parse(String(before.approval?.params_json))).toMatchObject({
      node_id: a.id,
      command: "systemctl restart demo",
      cwd: ".",
    });
    expect(before.run).toMatchObject({
      status: "waiting",
      authorized_machine_id: a.id,
      authorized_machine_role: "server",
    });
    expect(before.cards.map((c) => c.target_channel).sort()).toEqual([
      "chat:web",
      `task:${taskId}`,
    ]);
    expect(a.frames).toEqual([]);
    expect(b.frames).toEqual([]);

    const [first, second] = await Promise.all([
      f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" }),
      f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" }),
    ]);
    expect([first.status, second.status].sort()).toEqual([202, 409]);
    await f.waitDone(taskId);

    const after = await f.readApprovalSnapshot(approval.id, taskId);
    expect(after.approval?.status).toBe("approved");
    expect(after.approval?.resolved_at).not.toBeNull();
    expect(JSON.parse(String(after.approval?.execution_result_json))).toMatchObject({
      ok: true,
      exitCode: 0,
      timedOut: false,
    });
    expect(a.frames.map((frame) => frame.method)).toEqual(["exec"]);
    expect(b.frames).toEqual([]);

    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(409);
    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "reject" })).status,
    ).toBe(409);
    expect(a.frames).toHaveLength(1);
    expect(b.frames).toEqual([]);
    wsA.close();
    wsB.close();
  }, 15000);

  it("rejects approval with 409 when task run binding drifts from an intact approval binding", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const b = await f.pair("server-b");
    const wsA = await a.connect();
    const wsB = await b.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    await runInDurableObject(f.hub(), async (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      await db.run(
        `UPDATE task_runs SET authorized_machine_id = ? WHERE id = ?`,
        b.id,
        approval.run_id,
      );
    });

    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(409);
    const snapshot = await f.readApprovalSnapshot(approval.id, taskId);
    expect(snapshot.approval?.status).toBe("pending");
    expect(snapshot.approval?.authorized_machine_id).toBe(a.id);
    expect(a.frames).toEqual([]);
    expect(b.frames).toEqual([]);
    wsA.close();
    wsB.close();
  }, 15000);

  it("never executes or duplicates an approval after a fault during binding update and expires it on alarm", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const wsA = await a.connect();

    let updateFaults = 0;
    await runInDurableObject(f.hub(), (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      const originalRun = db.run.bind(db);
      db.run = async (sql, ...params) => {
        if (sql.includes("UPDATE approvals SET authorized_machine_id")) {
          updateFaults += 1;
          throw new Error("injected binding update fault");
        }
        return originalRun(sql, ...params);
      };
    });

    await f.startExecTask(a.id);
    await expect.poll(() => updateFaults, { timeout: 5000 }).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await f.restart();
    const wsARestarted = await a.connect();

    const pending = (
      await (await f.request("/api/approvals?status=pending")).json<{ items: Approval[] }>()
    ).items;
    expect(pending).toHaveLength(1);
    const orphanId = pending[0]!.id;
    expect(a.frames).toEqual([]);

    expect(
      (await f.request(`/api/approvals/${orphanId}/resolve`, { decision: "approve" })).status,
    ).toBe(409);
    expect(a.frames).toEqual([]);

    await f.hub().advanceClock(48 * 3600 * 1000 + 1);
    await f.runAlarm();
    const afterExpire = await runInDurableObject(f.hub(), async (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      return db.get<{ status: string; execution_result_json: string | null }>(
        `SELECT status, execution_result_json FROM approvals WHERE id = ?`,
        orphanId,
      );
    });
    expect(afterExpire).toEqual({ status: "expired", execution_result_json: null });
    expect(a.frames).toEqual([]);
    wsA.close();
    wsARestarted.close();
  }, 15000);

  it("does not execute or fall back to a promoted Home after the bound server is removed", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const b = await f.pair("server-b");
    const wsA = await a.connect();
    const wsB = await b.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    await f.hub().removeMachineNode(a.id);
    await f.hub().patchMachineNode(b.id, { role: "primary" });

    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(202);
    await f.waitDone(taskId);
    expect(a.frames).toEqual([]);
    expect(b.frames).toEqual([]);
    wsA.close();
    wsB.close();
  }, 15000);

  it("does not execute or fall back to the new Home after Home replacement", async () => {
    const f = await setupApprovalWorld();
    const home1 = await f.pair("home-1", "primary");
    const home2 = await f.pair("home-2", "server");
    const ws1 = await home1.connect();
    const ws2 = await home2.connect();
    await f.hub().patchMachineNode(home1.id, { trust_mode: "confirm_high_risk" });

    const taskId = await f.startExecTask(home1.id, { omitAuthorized: true });
    const approval = await f.waitPending(taskId);

    await f.hub().patchMachineNode(home2.id, { role: "primary" });
    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(202);
    await f.waitDone(taskId);
    expect(home1.frames).toEqual([]);
    expect(home2.frames).toEqual([]);
    ws1.close();
    ws2.close();
  }, 15000);

  it("expires a parked approval even after trust mode changes to autonomous", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const wsA = await a.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    await f.hub().patchMachineNode(a.id, { trust_mode: "autonomous" });
    await f.hub().advanceClock(48 * 3600 * 1000 + 1);

    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(409);
    const after = await f.readApprovalSnapshot(approval.id, taskId);
    expect(after.approval?.status).toBe("expired");
    expect(after.approval?.execution_result_json).toBeNull();
    expect(a.frames).toEqual([]);
    wsA.close();
  }, 15000);

  it("records no execution result after rejection and blocks subsequent approval", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const b = await f.pair("server-b");
    const wsA = await a.connect();
    const wsB = await b.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "reject" })).status,
    ).toBe(202);
    await f.waitDone(taskId);
    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(409);

    const after = await f.readApprovalSnapshot(approval.id, taskId);
    expect(after.approval?.status).toBe("rejected");
    expect(after.approval?.execution_result_json).toBeNull();
    expect(after.approval?.resolved_at).not.toBeNull();
    expect(a.frames).toEqual([]);
    expect(b.frames).toEqual([]);
    wsA.close();
    wsB.close();
  }, 15000);

  it("expires overdue approval during alarm without executing", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const wsA = await a.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    await f.hub().advanceClock(48 * 3600 * 1000 + 1);
    await f.runAlarm();

    const after = await f.readApprovalSnapshot(approval.id, taskId);
    expect(after.approval?.status).toBe("expired");
    expect(after.approval?.execution_result_json).toBeNull();
    expect(after.approval?.resolved_at).not.toBeNull();
    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(409);
    expect(a.frames).toEqual([]);
    wsA.close();
  }, 15000);
});
