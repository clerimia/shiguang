import { env, reset, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  defaultNotificationPreferences,
  machineInstallationSchema,
  notificationFor,
  type Approval,
  type MachineRpcRequest,
  type OutboxMessage,
} from "@shiguang/shared";
import { formatOutboundMessageText } from "../src/agent/extensions/messaging";
import { createApprovalIfAbsent, mapApproval } from "../src/durable/repos/approvals";
import type { SqliteDatabase } from "../src/durable/sqlite";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import {
  APPROVAL_SCOPE_DIGEST_KEY,
  attachApprovalScopeDigest,
  computeApprovalScopeDigest,
  normalizeMachineApprovalScope,
  normalizeMcpApprovalScope,
} from "../src/lib/approval-policy";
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
    const waitQuiescent = () =>
      runInDurableObject(hub(), (instance) =>
        (instance as unknown as { waitUntilQuiescent: () => Promise<void> }).waitUntilQuiescent(),
      );
    const readApprovalSnapshot = (approvalId: string, taskId: string) =>
      runInDurableObject(hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        const approval = await db.get<Record<string, unknown>>(
          `SELECT id, task_id, run_id, authorized_machine_id, tool_name, tool_call_id, status,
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
      waitQuiescent,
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
    expect(approval).toMatchObject({
      task_id: taskId,
      authorized_machine_id: a.id,
      tool_name: "machine_exec",
      status: "pending",
      payload: { node_id: a.id, command: "systemctl restart demo", cwd: "." },
    });
    expect(approval.run_id).toBeTruthy();
    expect(approval.tool_call_id).toBeTruthy();
    const ttlMs = Date.parse(approval.expires_at) - Date.parse(approval.created_at);
    expect(ttlMs).toBeGreaterThan(48 * 3600 * 1000 - 5_000);
    expect(ttlMs).toBeLessThanOrEqual(48 * 3600 * 1000);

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

  it.each(["BEFORE INSERT", "AFTER INSERT"] as const)(
    "exposes no partial approval or external call when persistence fails on %s",
    async (timing) => {
      await reset();
      const f = await setupApprovalWorld();
      const a = await f.pair("server-a");
      const wsA = await a.connect();

      await runInDurableObject(f.hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        await db.run(
          `CREATE TRIGGER test_fail_approval ${timing} ON approvals
           BEGIN SELECT RAISE(ABORT, 'injected approval persistence failure'); END`,
        );
      });

      const taskId = await f.startExecTask(a.id);
      await f.waitDone(taskId);
      await f.waitQuiescent();
      await f.restart();
      const wsARestarted = await a.connect();

      const items = (await (await f.request("/api/approvals")).json<{ items: Approval[] }>()).items;
      expect(items).toEqual([]);
      const cards = await runInDurableObject(f.hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        return db.all<{ id: string }>(
          `SELECT id FROM outbox WHERE parts_json LIKE '%"approval_request"%'`,
        );
      });
      expect(cards).toEqual([]);
      expect(a.frames).toEqual([]);

      // After removing the fault, a new task creates a complete snapshot and executes once.
      await runInDurableObject(f.hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        await db.run(`DROP TRIGGER IF EXISTS test_fail_approval`);
      });
      const recoveredTaskId = await f.startExecTask(a.id);
      const recoveredApproval = await f.waitPending(recoveredTaskId);
      expect(recoveredApproval).toMatchObject({
        task_id: recoveredTaskId,
        authorized_machine_id: a.id,
        tool_name: "machine_exec",
        status: "pending",
        payload: { node_id: a.id, command: "systemctl restart demo", cwd: "." },
      });
      expect(JSON.stringify(recoveredApproval)).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
      expect(
        (await f.request(`/api/approvals/${recoveredApproval.id}/resolve`, { decision: "approve" }))
          .status,
      ).toBe(202);
      await f.waitDone(recoveredTaskId);
      await f.waitQuiescent();
      expect(a.frames.map((frame) => frame.method)).toEqual(["exec"]);
      wsA.close();
      wsARestarted.close();
    },
    15000,
  );

  it("rejects incomplete machine approval creation and keeps duplicate creation immutable", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const b = await f.pair("server-b");
    const digestA = await computeApprovalScopeDigest(
      normalizeMachineApprovalScope(
        "machine_exec",
        { command: "systemctl restart demo", cwd: "." },
        a.id,
      )!,
    );
    const digestB = await computeApprovalScopeDigest(
      normalizeMachineApprovalScope("machine_exec", { command: "rm -rf /", cwd: "/tmp" }, b.id)!,
    );

    const result = await runInDurableObject(f.hub(), async (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      let missingRejected = false;
      try {
        await createApprovalIfAbsent(
          db,
          {
            id: "appr_missing_device",
            sessionId: "task_1",
            taskId: "task_1",
            runId: "run_1",
            toolTaskId: 1,
            toolName: "machine_exec",
            toolCallId: "call_1",
            actionSummary: "test",
            riskLevel: "critical",
            params: attachApprovalScopeDigest(
              { node_id: a.id, command: "systemctl restart demo", cwd: "." },
              digestA,
            ),
            expiresAt: Date.now() + 48 * 3600 * 1000,
          },
          Date.now(),
        );
      } catch {
        missingRejected = true;
      }
      const missingRow = await db.get<{ id: string }>(
        `SELECT id FROM approvals WHERE id = ?`,
        "appr_missing_device",
      );

      let missingDigestRejected = false;
      try {
        await createApprovalIfAbsent(
          db,
          {
            id: "appr_missing_digest",
            sessionId: "task_1",
            taskId: "task_1",
            runId: "run_1",
            toolTaskId: 1,
            authorizedMachineId: a.id,
            toolName: "machine_exec",
            toolCallId: "call_digest",
            actionSummary: "test",
            riskLevel: "critical",
            params: { node_id: a.id, command: "systemctl restart demo", cwd: "." },
            expiresAt: Date.now() + 48 * 3600 * 1000,
          },
          Date.now(),
        );
      } catch {
        missingDigestRejected = true;
      }
      const missingDigestRow = await db.get<{ id: string }>(
        `SELECT id FROM approvals WHERE id = ?`,
        "appr_missing_digest",
      );

      const now = Date.now();
      const first = await createApprovalIfAbsent(
        db,
        {
          id: "appr_dup_atomic",
          sessionId: "task_1",
          taskId: "task_1",
          runId: "run_1",
          toolTaskId: 2,
          authorizedMachineId: a.id,
          toolName: "machine_exec",
          toolCallId: "call_2",
          actionSummary: "original",
          riskLevel: "critical",
          params: attachApprovalScopeDigest(
            { node_id: a.id, command: "systemctl restart demo", cwd: "." },
            digestA,
          ),
          expiresAt: now + 48 * 3600 * 1000,
        },
        now,
      );
      const second = await createApprovalIfAbsent(
        db,
        {
          id: "appr_dup_atomic",
          sessionId: "task_2",
          taskId: "task_2",
          runId: "run_2",
          toolTaskId: 3,
          authorizedMachineId: b.id,
          toolName: "machine_exec",
          toolCallId: "call_3",
          actionSummary: "mutated",
          riskLevel: "high",
          params: attachApprovalScopeDigest(
            { node_id: b.id, command: "rm -rf /", cwd: "/tmp" },
            digestB,
          ),
          expiresAt: now + 1000,
        },
        now + 100,
      );
      const rows = await db.all<Record<string, unknown>>(
        `SELECT id, task_id, run_id, tool_call_id, authorized_machine_id, action_summary, params_json
           FROM approvals WHERE id = ?`,
        "appr_dup_atomic",
      );
      return {
        missingRejected,
        missingRow: missingRow ?? null,
        missingDigestRejected,
        missingDigestRow: missingDigestRow ?? null,
        first,
        second,
        rows,
      };
    });

    expect(result.missingRejected).toBe(true);
    expect(result.missingRow).toBeNull();
    expect(result.missingDigestRejected).toBe(true);
    expect(result.missingDigestRow).toBeNull();
    expect(result.first).toBe(true);
    expect(result.second).toBe(false);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      task_id: "task_1",
      run_id: "run_1",
      tool_call_id: "call_2",
      authorized_machine_id: a.id,
      action_summary: "original",
    });
    expect(JSON.parse(String(result.rows[0]?.params_json))).toMatchObject({
      node_id: a.id,
      command: "systemctl restart demo",
      cwd: ".",
      [APPROVAL_SCOPE_DIGEST_KEY]: digestA,
    });
  }, 15000);

  it.each([
    "missing_machine",
    "missing_run",
    "missing_digest",
    "task_mismatch",
    "payload_mismatch",
  ] as const)(
    "fails closed with 409 when a machine approval has %s",
    async (defect) => {
      const f = await setupApprovalWorld();
      const a = await f.pair("server-a");
      const b = await f.pair("server-b");
      const wsA = await a.connect();
      const wsB = await b.connect();
      await f.hub().patchMachineNode(b.id, { role: "primary" });
      const taskId = await f.startExecTask(a.id);
      const approval = await f.waitPending(taskId);

      await runInDurableObject(f.hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        if (defect === "missing_machine") {
          await db.run(
            `UPDATE approvals SET authorized_machine_id = NULL WHERE id = ?`,
            approval.id,
          );
        } else if (defect === "missing_run") {
          await db.run(`UPDATE approvals SET run_id = NULL WHERE id = ?`, approval.id);
        } else if (defect === "missing_digest") {
          await db.run(
            `UPDATE approvals SET params_json = ? WHERE id = ?`,
            JSON.stringify({ node_id: a.id, command: "systemctl restart demo", cwd: "." }),
            approval.id,
          );
        } else if (defect === "task_mismatch") {
          await db.run(`UPDATE approvals SET task_id = 'task_other' WHERE id = ?`, approval.id);
        } else {
          await db.run(
            `UPDATE approvals SET params_json = ? WHERE id = ?`,
            JSON.stringify({ node_id: b.id, command: "systemctl restart demo", cwd: "." }),
            approval.id,
          );
        }
      });

      expect(
        (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
      ).toBe(409);
      const snapshot = await f.readApprovalSnapshot(approval.id, taskId);
      expect(snapshot.approval?.status).toBe("pending");
      expect(snapshot.approval?.execution_result_json).toBeNull();
      expect(a.frames).toEqual([]);
      expect(b.frames).toEqual([]);
      wsA.close();
      wsB.close();
    },
    15000,
  );

  it("validates each approval against its own linked Run when a Task has multiple Runs", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const b = await f.pair("server-b");
    const wsA = await a.connect();
    const wsB = await b.connect();
    const taskId = await f.startExecTask(a.id);
    const app1 = await f.waitPending(taskId);

    // Move the parent Task default to server-b and record a second Run on server-b.
    const app2Id = "appr_run2";
    const app2Digest = await computeApprovalScopeDigest(
      normalizeMachineApprovalScope(
        "machine_exec",
        { command: "systemctl restart demo", cwd: "." },
        b.id,
      )!,
    );
    await runInDurableObject(f.hub(), async (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      const now = Date.now();
      await db.run(
        `UPDATE tasks SET authorized_machine_id = ?, authorized_machine_role = 'server' WHERE id = ?`,
        b.id,
        taskId,
      );
      await db.run(
        `INSERT INTO task_runs
          (id, task_id, session_kind, status, trigger_type, trigger_source,
           source_channel, target_channel, authorized_machine_id, authorized_machine_role,
           started_at, updated_at)
         VALUES ('run_second', ?, 'task', 'waiting', 'user_message', 'manual',
                 'web', 'web', ?, 'server', ?, ?)`,
        taskId,
        b.id,
        now,
        now,
      );
      await createApprovalIfAbsent(
        db,
        {
          id: app2Id,
          sessionId: "run_second",
          taskId,
          runId: "run_second",
          toolTaskId: 99999,
          authorizedMachineId: b.id,
          toolName: "machine_exec",
          toolCallId: "call_run2",
          actionSummary: "run 2 op",
          riskLevel: "critical",
          params: attachApprovalScopeDigest(
            { node_id: b.id, command: "systemctl restart demo", cwd: "." },
            app2Digest,
          ),
          expiresAt: now + 48 * 3600 * 1000,
        },
        now,
      );
    });

    // Run 1's approval still validates against Run 1 (server-a), not Task default (server-b).
    expect(
      (await f.request(`/api/approvals/${app1.id}/resolve`, { decision: "approve" })).status,
    ).toBe(202);
    await f.waitQuiescent();
    await expect.poll(() => a.frames.length, { timeout: 5000 }).toBe(1);
    expect(a.frames.map((frame) => frame.method)).toEqual(["exec"]);
    expect(b.frames).toEqual([]);

    // Run 2's approval fails closed when Run 2's binding drifts away from server-b.
    await runInDurableObject(f.hub(), async (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      await db.run(`UPDATE task_runs SET authorized_machine_id = ? WHERE id = 'run_second'`, a.id);
    });
    expect(
      (await f.request(`/api/approvals/${app2Id}/resolve`, { decision: "approve" })).status,
    ).toBe(409);
    await f.waitQuiescent();
    expect(a.frames).toHaveLength(1);
    expect(b.frames).toEqual([]);
    wsA.close();
    wsB.close();
  }, 15000);

  it("keeps the original target when temporarily offline and never replays or transfers on reconnect", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const home = await f.pair("home-online", "primary");
    const wsA = await a.connect();
    const wsHome = await home.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    wsA.close();
    await expect
      .poll(async () => (await f.hub().listMachineNodes()).find((n) => n.id === a.id)?.status)
      .toBe("offline");

    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(202);
    await f.waitDone(taskId);
    await f.waitQuiescent();
    expect(a.frames).toEqual([]);
    expect(home.frames).toEqual([]);

    const wsAReconnected = await a.connect();
    await f.waitQuiescent();
    expect(a.frames).toEqual([]);
    expect(home.frames).toEqual([]);
    wsAReconnected.close();
    wsHome.close();
  }, 15000);

  it("blocks a cancelled task's approval from ever resuming execution", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const wsA = await a.connect();
    const taskId = await f.startExecTask(a.id);
    const approval = await f.waitPending(taskId);

    expect(await f.hub().cancelTask(taskId)).toBe(true);
    await f.waitQuiescent();
    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(409);
    const snapshot = await f.readApprovalSnapshot(approval.id, taskId);
    expect(snapshot.approval?.status).toBe("rejected");
    expect(snapshot.approval?.execution_result_json).toBeNull();
    expect(a.frames).toEqual([]);
    wsA.close();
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

  it("keeps machine_write content and digest out of public approval cards and blocks tampered digest on resume", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-a");
    const wsA = await a.connect();
    const secretContent = "TOP_SECRET_WRITE_CONTENT_69";
    const startWrite = async () => {
      const directive = {
        tool: "machine_write",
        args: { node_id: a.id, path: "deploy.sh", content: secretContent, append: true },
        report: { kind: "success", summary: "写入完成", user_facing_message: "已写入" },
      };
      const res = await f.request("/api/tasks", {
        kind: "one_off",
        authorized_machine_id: a.id,
        title: "写入审批隐私",
        prompt: `[mock]${JSON.stringify(directive)}`,
      });
      expect(res.status).toBe(201);
      return (await res.json<{ id: string }>()).id;
    };

    const taskId = await startWrite();
    const approval = await f.waitPending(taskId);
    expect(approval.payload).toMatchObject({
      node_id: a.id,
      path: "deploy.sh",
      append: true,
    });
    expect(JSON.stringify(approval)).not.toContain(secretContent);
    expect(JSON.stringify(approval)).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);

    const outboxCards = await runInDurableObject(f.hub(), async (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      return db.all<{ parts_json: string }>(
        `SELECT parts_json FROM outbox WHERE run_answer_id IN (?, ?)`,
        `approval:${approval.id}`,
        `approval:${approval.id}:chat`,
      );
    });
    expect(outboxCards.length).toBeGreaterThanOrEqual(1);
    for (const card of outboxCards) {
      expect(card.parts_json).not.toContain(secretContent);
      expect(card.parts_json).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
    }

    // Tamper the persisted digest to simulate mismatched write content on resume.
    await runInDurableObject(f.hub(), async (instance) => {
      const db = (instance as unknown as { db: SqliteDatabase }).db;
      await db.run(
        `UPDATE approvals SET params_json = ? WHERE id = ?`,
        JSON.stringify(
          attachApprovalScopeDigest(
            { node_id: a.id, path: "deploy.sh", append: true },
            "f".repeat(64),
          ),
        ),
        approval.id,
      );
    });
    expect(
      (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
    ).toBe(202);
    await f.waitDone(taskId);
    await f.waitQuiescent();
    expect(a.frames).toEqual([]);

    // Positive control: untouched write approval succeeds once with exact content.
    const validTaskId = await startWrite();
    const validApproval = await f.waitPending(validTaskId);
    expect(
      (await f.request(`/api/approvals/${validApproval.id}/resolve`, { decision: "approve" }))
        .status,
    ).toBe(202);
    await f.waitDone(validTaskId);
    await f.waitQuiescent();
    expect(a.frames).toHaveLength(1);
    expect(a.frames[0]?.method).toBe("write");
    expect(a.frames[0]?.params).toMatchObject({
      path: "deploy.sh",
      content: secretContent,
      append: true,
    });
    wsA.close();
  }, 15000);

  it.each([
    { args: "{}", emptyEdit: false },
    { args: "  ", emptyEdit: false },
    { args: undefined, emptyEdit: false },
    { args: "{}", emptyEdit: true },
  ])(
    "accepts an unchanged owner card with empty MCP arguments ($args, empty edit $emptyEdit)",
    async ({ args, emptyEdit }) => {
      const f = await setupApprovalWorld();
      const send = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => Response.json({ result: { content: [] } }));
      try {
        const server = await f.request("/api/settings/capabilities/mcp", {
          name: "Empty input",
          url: "https://mcp.example.test/empty",
          transport: "streamable_http",
          enabled: true,
          require_approval: true,
          allowed_tools: ["ping"],
        });
        const { id } = await server.json<{ id: string }>();
        const task = await f.request("/api/tasks", {
          kind: "one_off",
          title: "空参数审批",
          prompt: `[mock]${JSON.stringify({ tool: "mcp_call", args: { server_id: id, tool_name: "ping", arguments_json: args }, report: { kind: "success", summary: "ok", user_facing_message: "ok" } })}`,
        });
        const taskId = (await task.json<{ id: string }>()).id;
        const card = await f.waitPending(taskId);
        // 主人不改动输入时，Web 仍按卡片默认值回传可编辑字段。
        const fields = Object.fromEntries(
          card.editable_fields.map((field) => [field.key, field.value]),
        );
        const response = await f.request(`/api/approvals/${card.id}/resolve`, {
          decision: "approve",
          edited_params: emptyEdit ? {} : fields,
        });
        expect(response.status).toBe(202);
        await f.waitDone(taskId);
        await f.waitQuiescent();
        expect(send).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body)).params.arguments).toEqual({});
      } finally {
        send.mockRestore();
      }
    },
  );

  it("enforces MCP approval scope, confirmation checks, unbound approval support, and UserHub callMcpTool defense-in-depth", async () => {
    const f = await setupApprovalWorld();
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fetchCalls.push({ url, body });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "mcp-ok" }] },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });

    try {
      const mcpRes = await f.request("/api/settings/capabilities/mcp", {
        name: "Guarded MCP",
        url: "https://mcp.example.test/guarded",
        transport: "streamable_http",
        enabled: true,
        require_approval: true,
        allowed_tools: ["create_issue", "delete_repo"],
      });
      expect(mcpRes.status).toBe(201);
      const mcp = await mcpRes.json<{ id: string }>();

      const taskRes = await f.request("/api/tasks", {
        kind: "one_off",
        title: "MCP 审批校验",
        prompt: `[mock]${JSON.stringify({
          tool: "mcp_call",
          args: {
            server_id: mcp.id,
            tool_name: "create_issue",
            arguments_json: '{"b":2,"a":1}',
          },
          report: { kind: "success", summary: "ok", user_facing_message: "ok" },
        })}`,
      });
      expect(taskRes.status).toBe(201);
      const { id: taskId } = await taskRes.json<{ id: string }>();
      const approval = await f.waitPending(taskId);

      // Public payload omits raw arguments_json and internal digest.
      expect(approval.payload).toEqual({
        server_id: mcp.id,
        server_name: "Guarded MCP",
        tool_name: "create_issue",
      });
      expect(JSON.stringify(approval.payload)).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
      expect(JSON.stringify(approval.payload)).not.toContain("arguments_json");

      // Malformed edited arguments_json fails confirmation with 400 and leaves approval pending.
      expect(
        (
          await f.request(`/api/approvals/${approval.id}/resolve`, {
            decision: "approve",
            edited_params: { arguments_json: "[]" },
          })
        ).status,
      ).toBe(400);
      expect((await f.waitPending(taskId)).status).toBe("pending");

      // Revoking the tool causes confirmation to fail closed with 409.
      expect(
        (
          await f.request(
            `/api/settings/capabilities/mcp/${mcp.id}`,
            { allowed_tools: ["delete_repo"] },
            "PATCH",
          )
        ).status,
      ).toBe(200);
      expect(
        (await f.request(`/api/approvals/${approval.id}/resolve`, { decision: "approve" })).status,
      ).toBe(409);
      expect(fetchCalls).toEqual([]);

      // Restoring permission allows approval and executes exactly once with edited args.
      expect(
        (
          await f.request(
            `/api/settings/capabilities/mcp/${mcp.id}`,
            { allowed_tools: ["create_issue", "delete_repo"] },
            "PATCH",
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await f.request(`/api/approvals/${approval.id}/resolve`, {
            decision: "approve",
            edited_params: { arguments_json: '{"title":"approved-edit"}' },
          })
        ).status,
      ).toBe(202);
      await f.waitDone(taskId);
      await f.waitQuiescent();
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]?.body.params).toEqual({
        name: "create_issue",
        arguments: { title: "approved-edit" },
      });

      // Valid unbound MCP approval (no task_id, run_id, or authorized_machine_id) works and
      // UserHub.callMcpTool blocks mismatched args, wrong tool, and missing digest.
      const unboundDigest = await computeApprovalScopeDigest(
        normalizeMcpApprovalScope(mcp.id, "create_issue", { key: "expected" }),
      );
      await runInDurableObject(f.hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        const now = Date.now();
        await createApprovalIfAbsent(
          db,
          {
            id: "appr_unbound_mcp",
            sessionId: "main",
            taskId: null,
            runId: null,
            toolTaskId: 77,
            authorizedMachineId: null,
            toolName: "mcp_call",
            toolCallId: "call_unbound",
            actionSummary: "unbound mcp",
            riskLevel: "high",
            params: attachApprovalScopeDigest(
              { server_id: mcp.id, server_name: "Guarded MCP", tool_name: "create_issue" },
              unboundDigest,
            ),
            expiresAt: now + 60_000,
          },
          now,
        );
        await db.run(
          `UPDATE approvals SET status = 'approved', resolved_at = ? WHERE id = 'appr_unbound_mcp'`,
          now,
        );

        const host = (
          instance as unknown as {
            createHost: () => {
              callMcpTool: (
                serverId: string,
                toolName: string,
                args: Record<string, unknown>,
                approvalId?: string,
              ) => Promise<{ text: string; isError: boolean }>;
            };
          }
        ).createHost();

        const mismatched = await host.callMcpTool(
          mcp.id,
          "create_issue",
          { key: "tampered" },
          "appr_unbound_mcp",
        );
        expect(mismatched.isError).toBe(true);
        expect(fetchCalls).toHaveLength(1);

        const wrongTool = await host.callMcpTool(
          mcp.id,
          "delete_repo",
          { key: "expected" },
          "appr_unbound_mcp",
        );
        expect(wrongTool.isError).toBe(true);
        expect(fetchCalls).toHaveLength(1);

        const matched = await host.callMcpTool(
          mcp.id,
          "create_issue",
          { key: "expected" },
          "appr_unbound_mcp",
        );
        expect(matched.isError).toBe(false);
        expect(fetchCalls).toHaveLength(2);
      });
    } finally {
      vi.restoreAllMocks();
    }
  }, 15000);

  it("enforces final-stage MCP permission tightening and corrupt-edit fail-closed during delayed async work", async () => {
    const f = await setupApprovalWorld();
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fetchCalls.push({ url, body });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "mcp-ok" }] },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });

    try {
      const mcpRes = await f.request("/api/settings/capabilities/mcp", {
        name: "Delayed MCP",
        url: "https://mcp.example.test/delayed",
        transport: "streamable_http",
        enabled: true,
        require_approval: true,
        allowed_tools: ["create_issue", "other_tool"],
      });
      expect(mcpRes.status).toBe(201);
      const mcp = await mcpRes.json<{ id: string }>();

      const origDigest = crypto.subtle.digest.bind(crypto.subtle);
      const callHost = async (
        runTighten: (db: SqliteDatabase) => Promise<void>,
        approvalId: string,
        args: Record<string, unknown> = { key: "v1" },
      ) =>
        runInDurableObject(f.hub(), async (instance) => {
          const db = (instance as unknown as { db: SqliteDatabase }).db;
          let tightened = false;
          const digestSpy = vi
            .spyOn(crypto.subtle, "digest")
            .mockImplementation(async (algorithm, data) => {
              const result = await origDigest(algorithm, data);
              if (!tightened) {
                tightened = true;
                await new Promise((resolve) => setTimeout(resolve, 25));
                await runTighten(db);
              }
              return result;
            });
          try {
            const host = (
              instance as unknown as {
                createHost: () => {
                  callMcpTool: (
                    serverId: string,
                    toolName: string,
                    args: Record<string, unknown>,
                    approvalId?: string,
                  ) => Promise<{ text: string; isError: boolean }>;
                };
              }
            ).createHost();
            return await host.callMcpTool(mcp.id, "create_issue", args, approvalId);
          } finally {
            digestSpy.mockRestore();
          }
        });

      const seedApproval = async (id: string, editedParamsJson: string | null = null) => {
        const digest = await computeApprovalScopeDigest(
          normalizeMcpApprovalScope(mcp.id, "create_issue", { key: "v1" }),
        );
        await runInDurableObject(f.hub(), async (instance) => {
          const db = (instance as unknown as { db: SqliteDatabase }).db;
          const now = Date.now();
          await db.run(
            `UPDATE mcp_servers SET enabled = 1, require_approval = 1, allowed_tools_json = ?, url = ? WHERE id = ?`,
            JSON.stringify(["create_issue", "other_tool"]),
            "https://mcp.example.test/delayed",
            mcp.id,
          );
          await db.run(`DELETE FROM task_runs WHERE id = 'run_delay_mcp'`);
          await db.run(`DELETE FROM tasks WHERE id = 'task_delay_mcp'`);
          await db.run(
            `INSERT INTO tasks (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel, effort, created_at, updated_at)
             VALUES ('task_delay_mcp', 'one_off', 'delay', 'delay', 'running', 'user_request', 'web', 'web', 'web', 'medium', ?, ?)`,
            now,
            now,
          );
          await db.run(
            `INSERT INTO task_runs (id, task_id, session_kind, status, trigger_type, trigger_source, source_channel, target_channel, started_at, updated_at)
             VALUES ('run_delay_mcp', 'task_delay_mcp', 'task', 'running', 'user_message', 'manual', 'web', 'web', ?, ?)`,
            now,
            now,
          );
          await createApprovalIfAbsent(
            db,
            {
              id,
              sessionId: "task_delay_mcp",
              taskId: "task_delay_mcp",
              runId: "run_delay_mcp",
              toolTaskId: 101,
              authorizedMachineId: null,
              toolName: "mcp_call",
              toolCallId: `call_${id}`,
              actionSummary: "delayed mcp",
              riskLevel: "high",
              params: attachApprovalScopeDigest(
                { server_id: mcp.id, server_name: "Delayed MCP", tool_name: "create_issue" },
                digest,
              ),
              expiresAt: now + 60_000,
            },
            now,
          );
          await db.run(
            `UPDATE approvals SET status = 'approved', resolved_at = ?, edited_params_json = ? WHERE id = ?`,
            now,
            editedParamsJson,
            id,
          );
        });
      };

      const scenarios: Array<{
        id: string;
        tighten: (db: SqliteDatabase) => Promise<void>;
      }> = [
        {
          id: "appr_delay_disable",
          tighten: async (db) => {
            await db.run(`UPDATE mcp_servers SET enabled = 0 WHERE id = ?`, mcp.id);
          },
        },
        {
          id: "appr_delay_revoke_tool",
          tighten: async (db) => {
            await db.run(
              `UPDATE mcp_servers SET allowed_tools_json = ? WHERE id = ?`,
              JSON.stringify(["other_tool"]),
              mcp.id,
            );
          },
        },
        {
          id: "appr_delay_url_change",
          tighten: async (db) => {
            await db.run(
              `UPDATE mcp_servers SET url = ? WHERE id = ?`,
              "https://mcp.example.test/mutated",
              mcp.id,
            );
          },
        },
        {
          id: "appr_delay_reject_approval",
          tighten: async (db) => {
            await db.run(
              `UPDATE approvals SET status = 'rejected' WHERE id = 'appr_delay_reject_approval'`,
            );
          },
        },
        {
          id: "appr_delay_cancel_run",
          tighten: async (db) => {
            await db.run(`UPDATE task_runs SET status = 'cancelled' WHERE id = 'run_delay_mcp'`);
          },
        },
      ];

      for (const scenario of scenarios) {
        await seedApproval(scenario.id);
        const result = await callHost(scenario.tighten, scenario.id);
        expect(result.isError).toBe(true);
        await f.waitQuiescent();
        expect(fetchCalls).toHaveLength(0);
      }

      // Corrupt edited_params_json on approved DB row must fail closed without calling external MCP.
      await seedApproval("appr_delay_corrupt_edit", "{corrupt");
      const corruptRes = await callHost(async () => undefined, "appr_delay_corrupt_edit");
      expect(corruptRes.isError).toBe(true);
      await f.waitQuiescent();
      expect(fetchCalls).toHaveLength(0);

      // Positive control: delayed digest with intact permissions executes exactly once.
      await seedApproval("appr_delay_ok");
      const okRes = await callHost(async () => undefined, "appr_delay_ok");
      expect(okRes.isError).toBe(false);
      await f.waitQuiescent();
      expect(fetchCalls).toHaveLength(1);

      // Unapproved MCP call: flipping require_approval=1 / disabling / revoking during delayed decrypt blocks external fetch.
      const autoMcpRes = await f.request("/api/settings/capabilities/mcp", {
        name: "Auto Delayed MCP",
        url: "https://mcp.example.test/auto-delayed",
        transport: "streamable_http",
        enabled: true,
        require_approval: false,
        allowed_tools: ["ping"],
        auth_header: "Bearer secret-auto-token",
      });
      expect(autoMcpRes.status).toBe(201);
      const autoMcp = await autoMcpRes.json<{ id: string }>();
      const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      for (const patchSql of [
        `UPDATE mcp_servers SET enabled = 0 WHERE id = ?`,
        `UPDATE mcp_servers SET allowed_tools_json = '["other"]' WHERE id = ?`,
        `UPDATE mcp_servers SET require_approval = 1 WHERE id = ?`,
      ]) {
        await runInDurableObject(f.hub(), async (instance) => {
          const db = (instance as unknown as { db: SqliteDatabase }).db;
          await db.run(
            `UPDATE mcp_servers SET enabled = 1, require_approval = 0, allowed_tools_json = '["ping"]' WHERE id = ?`,
            autoMcp.id,
          );
          let tightened = false;
          const decryptSpy = vi
            .spyOn(crypto.subtle, "decrypt")
            .mockImplementation(async (alg, key, data) => {
              const plain = await origDecrypt(alg, key, data);
              if (!tightened) {
                tightened = true;
                await new Promise((resolve) => setTimeout(resolve, 25));
                await db.run(patchSql, autoMcp.id);
              }
              return plain;
            });
          try {
            const host = (
              instance as unknown as {
                createHost: () => {
                  callMcpTool: (
                    serverId: string,
                    toolName: string,
                    args: Record<string, unknown>,
                  ) => Promise<{ text: string; isError: boolean }>;
                };
              }
            ).createHost();
            const res = await host.callMcpTool(autoMcp.id, "ping", {});
            expect(res.isError).toBe(true);
          } finally {
            decryptSpy.mockRestore();
          }
        });
        await f.waitQuiescent();
        expect(fetchCalls).toHaveLength(1);
      }
    } finally {
      vi.restoreAllMocks();
    }
  }, 15000);

  it("rechecks trust after the tool selected a previously autonomous device", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("trust-change", "primary");
    const ws = await a.connect();
    try {
      await runInDurableObject(f.hub(), async (hub) => {
        const runtime = hub["machineRuntime"];
        const list = runtime.list.bind(runtime);
        const change = vi.spyOn(runtime, "list").mockImplementationOnce(async () => {
          const nodes = await list();
          expect(nodes.find((node) => node.id === a.id)?.trust_mode).toBe("autonomous");
          await hub.patchMachineNode(a.id, { trust_mode: "confirm_high_risk" });
          return nodes;
        });
        try {
          await expect(
            hub["createHost"]().machineExec({
              nodeId: a.id,
              binding: { id: a.id, role: "primary" },
              command: "systemctl restart demo",
            }),
          ).rejects.toThrow(/审批/);
        } finally {
          change.mockRestore();
        }
      });
      await f.waitQuiescent();
      expect(a.frames).toEqual([]);
    } finally {
      ws.close();
    }
  }, 15000);

  it("blocks delayed machine RPC dispatch when device permissions tighten before send", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-delay");
    const wsA = await a.connect();

    try {
      await runInDurableObject(f.hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        const origAll = db.all.bind(db);
        let tightened = false;
        const allSpy = vi.spyOn(db, "all").mockImplementation(async (sql, ...params) => {
          const rows = await origAll(sql, ...params);
          if (!tightened && String(sql).includes("FROM machine_nodes")) {
            tightened = true;
            await new Promise((resolve) => setTimeout(resolve, 25));
            await db.run(`UPDATE machine_nodes SET enabled = 0 WHERE id = ?`, a.id);
          }
          return rows;
        });
        try {
          await expect(
            (
              instance as unknown as { callMachineRpc: (...args: unknown[]) => Promise<unknown> }
            ).callMachineRpc("exec", { command: "id" }, 5_000, a.id, a.id, "server"),
          ).rejects.toThrow();
        } finally {
          allSpy.mockRestore();
        }
      });
      // Re-enable before positive control wait
      await f.waitQuiescent();
      expect(a.frames).toEqual([]);
    } finally {
      wsA.close();
    }
  }, 15000);

  it("audits entire approval card and all delivery projections (API, WS, Outbox, IM, Push, Inspector, logs)", async () => {
    const f = await setupApprovalWorld();
    const a = await f.pair("server-proj");
    const wsA = await a.connect();
    const logChunks: string[] = [];
    const logSpies = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logChunks.push(
          args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
        );
      }),
    );

    const wsFrames: string[] = [];
    const wsUpgrade = await app.request(
      "/ws",
      {
        headers: {
          cookie: `${SESSION_COOKIE}=${await issueSessionToken((env as unknown as Env).SESSION_SECRET!, 1)}`,
          Upgrade: "websocket",
        },
      },
      env as unknown as Env,
    );
    const webWs = wsUpgrade.webSocket!;
    webWs.accept();
    webWs.addEventListener("message", (event) => wsFrames.push(String(event.data)));

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "ok" }] },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );

    try {
      const secretWrite = "SECRET_PROJ_WRITE_69";
      const secretUrl = "https://private.example.test/secret-proj-url";
      const secretRef = "SECRET_PROJ_REF_69";
      const secretText = "SECRET_PROJ_TEXT_69";
      const secretMcpArg = "SECRET_PROJ_MCP_ARG_69";

      const writeTaskRes = await f.request("/api/tasks", {
        kind: "one_off",
        authorized_machine_id: a.id,
        title: "投影审计写入",
        prompt: `[mock]${JSON.stringify({
          tool: "machine_write",
          args: { node_id: a.id, path: "secret.sh", content: secretWrite, append: true },
          report: { kind: "success", summary: "ok", user_facing_message: "ok" },
        })}`,
      });
      const writeTaskId = (await writeTaskRes.json<{ id: string }>()).id;
      const writeApproval = await f.waitPending(writeTaskId);

      const mcpRes = await f.request("/api/settings/capabilities/mcp", {
        name: "Projection MCP",
        url: "https://mcp.example.test/proj",
        transport: "streamable_http",
        enabled: true,
        require_approval: true,
        allowed_tools: ["create_issue"],
      });
      const mcp = await mcpRes.json<{ id: string }>();
      const mcpTaskRes = await f.request("/api/tasks", {
        kind: "one_off",
        title: "投影审计MCP",
        prompt: `[mock]${JSON.stringify({
          tool: "mcp_call",
          args: {
            server_id: mcp.id,
            tool_name: "create_issue",
            arguments_json: JSON.stringify({ note: secretMcpArg }),
          },
          report: { kind: "success", summary: "ok", user_facing_message: "ok" },
        })}`,
      });
      const mcpTaskId = (await mcpTaskRes.json<{ id: string }>()).id;
      const mcpApproval = await f.waitPending(mcpTaskId);

      // 1. Entire GET /api/approvals and GET /api/approvals/:id responses
      const listJson = await (await f.request("/api/approvals")).text();
      const writeDetailJson = await (await f.request(`/api/approvals/${writeApproval.id}`)).text();
      const mcpDetailText = await (await f.request(`/api/approvals/${mcpApproval.id}`)).text();
      const mcpDetail = JSON.parse(mcpDetailText) as { approval: Approval };

      for (const blob of [listJson, writeDetailJson, mcpDetailText]) {
        expect(blob).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
        expect(blob).not.toContain(secretWrite);
        expect(blob).not.toContain(secretUrl);
        expect(blob).not.toContain(secretRef);
        expect(blob).not.toContain(secretText);
      }
      // Owner legitimately keeps editable_fields on mcp_call while payload stays redacted.
      expect(mcpDetail.approval.payload).toEqual({
        server_id: mcp.id,
        server_name: "Projection MCP",
        tool_name: "create_issue",
      });
      expect(mcpDetail.approval.editable_fields).toEqual([
        {
          key: "arguments_json",
          label: "参数 JSON",
          type: "textarea",
          value: JSON.stringify({ note: secretMcpArg }),
        },
      ]);
      expect(writeApproval.editable_fields).toEqual([]);

      // 2. Entire Outbox rows (task & chat projections), IM text, and offline push payload
      const outboxMessages = await runInDurableObject(f.hub(), async (instance) => {
        const db = (instance as unknown as { db: SqliteDatabase }).db;
        const rows = await db.all<{
          id: string;
          target_channel: string;
          channel: "web" | "feishu";
          parts_json: string;
          turn_id: string;
          trigger_type: string;
          trigger_source: string;
          origin_message_id: string | null;
          is_final: number;
          notified: number;
          dispatch_status: "pending" | "sent";
          created_at: number;
        }>(
          `SELECT * FROM outbox WHERE run_answer_id IN (?, ?, ?, ?)`,
          `approval:${writeApproval.id}`,
          `approval:${writeApproval.id}:chat`,
          `approval:${mcpApproval.id}`,
          `approval:${mcpApproval.id}:chat`,
        );
        return rows.map((row) => ({
          id: row.id,
          target_channel: row.target_channel as OutboxMessage["target_channel"],
          channel: row.channel,
          parts: JSON.parse(row.parts_json) as OutboxMessage["parts"],
          lineage: {
            turn_id: row.turn_id,
            trigger_type: row.trigger_type as OutboxMessage["lineage"]["trigger_type"],
            trigger_source: row.trigger_source,
            origin_message_id: row.origin_message_id,
            source_channel: row.channel,
            is_final: row.is_final === 1,
          },
          notified: row.notified === 1,
          dispatch_status: row.dispatch_status,
          created_at: new Date(row.created_at).toISOString(),
        }));
      });
      expect(outboxMessages.length).toBe(4);
      for (const msg of outboxMessages) {
        const serialized = JSON.stringify(msg);
        expect(serialized).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
        expect(serialized).not.toContain(secretWrite);
        const imText = formatOutboundMessageText(msg, {
          publicBaseUrl: "https://app.example.test",
        });
        expect(imText).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
        expect(imText).not.toContain(secretWrite);
        expect(imText).not.toContain(secretMcpArg);
        const pushPayload = notificationFor(msg, {
          ...defaultNotificationPreferences,
          enabled: true,
        });
        if (pushPayload) {
          const pushText = JSON.stringify(pushPayload);
          expect(pushText).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
          expect(pushText).not.toContain(secretWrite);
          expect(pushText).not.toContain(secretMcpArg);
        }
      }

      // 诊断视图不承担审批编辑职责，近期消息也不能带出编辑框的原始值。
      const inspectorText = await (await f.request("/api/inspector/overview")).text();
      const inspector = JSON.parse(inspectorText) as {
        pending_approvals: unknown[];
        outbox_recent: OutboxMessage[];
      };
      expect(inspectorText).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
      expect(inspectorText).not.toContain(secretWrite);
      expect(inspectorText).not.toContain(secretMcpArg);
      expect(inspectorText).not.toContain(secretUrl);
      expect(inspectorText).not.toContain(secretRef);
      expect(inspectorText).not.toContain(secretText);
      expect(JSON.stringify(inspector.pending_approvals)).not.toContain(secretMcpArg);
      const mcpInspectorCard = inspector.outbox_recent
        .flatMap((msg) => msg.parts)
        .find((part) => part.type === "approval_request" && part.approval_id === mcpApproval.id);
      expect(mcpInspectorCard).toBeDefined();
      expect(
        JSON.stringify(
          mcpInspectorCard?.type === "approval_request" ? mcpInspectorCard.payload : null,
        ),
      ).not.toContain(secretMcpArg);

      // 4. Resolve and inspect WS broadcast frames
      expect(
        (await f.request(`/api/approvals/${writeApproval.id}/resolve`, { decision: "reject" }))
          .status,
      ).toBe(202);
      expect(
        (await f.request(`/api/approvals/${mcpApproval.id}/resolve`, { decision: "reject" }))
          .status,
      ).toBe(202);
      await f.waitQuiescent();
      const allWsText = wsFrames.join("\n");
      expect(allWsText).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
      expect(allWsText).not.toContain(secretWrite);
      expect(allWsText).not.toContain(secretUrl);
      expect(allWsText).not.toContain(secretRef);
      expect(allWsText).not.toContain(secretText);
      expect(allWsText).toContain("approval.resolved");
      // 认证后的 Web 消息直接渲染主人可编辑的审批卡，只有该字段允许携带原始参数。
      const ownerCards = wsFrames
        .map((frame) => JSON.parse(frame) as { message?: OutboxMessage })
        .flatMap((frame) => frame.message?.parts ?? [])
        .filter((part) => part.type === "approval_request" && part.approval_id === mcpApproval.id);
      expect(ownerCards.length).toBeGreaterThan(0);
      for (const part of ownerCards) {
        if (part.type !== "approval_request") throw new Error("missing approval");
        const { editable_fields, ...summary } = part;
        expect(editable_fields).toEqual(mcpDetail.approval.editable_fields);
        expect(JSON.stringify(summary)).not.toContain(secretMcpArg);
      }

      // 5. mapApproval defense-in-depth against tainted DB params_json and malformed edited_params_json
      const sanitizedBrowser = mapApproval({
        id: "appr_tainted",
        session_id: "task_1",
        task_id: "task_1",
        run_id: "run_1",
        tool_task_id: 1,
        authorized_machine_id: a.id,
        tool_name: "machine_browser",
        tool_call_id: "call_1",
        action_summary: "browser",
        risk_level: "high",
        params_json: JSON.stringify({
          node_id: a.id,
          name: "vps",
          action: "fill",
          spaceId: 2,
          url: secretUrl,
          ref: secretRef,
          text: secretText,
          [APPROVAL_SCOPE_DIGEST_KEY]: "a".repeat(64),
        }),
        editable_fields_json: "{not-json",
        edited_params_json: "[]",
        execution_result_json: "[]",
        status: "pending",
        expires_at: Date.now() + 60_000,
        created_at: Date.now(),
        resolved_at: null,
      });
      const taintedText = JSON.stringify(sanitizedBrowser);
      expect(sanitizedBrowser.payload).toEqual({
        node_id: a.id,
        name: "vps",
        action: "fill",
        spaceId: 2,
      });
      expect(sanitizedBrowser.editable_fields).toEqual([]);
      expect(sanitizedBrowser.edited_params).toBeNull();
      expect(sanitizedBrowser.execution_result).toBeNull();
      expect(taintedText).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
      expect(taintedText).not.toContain(secretUrl);
      expect(taintedText).not.toContain(secretRef);
      expect(taintedText).not.toContain(secretText);

      // 6. Logs captured across the entire lifecycle must never leak secrets or digests
      const logs = logChunks.join("\n");
      expect(logs).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
      expect(logs).not.toContain(secretWrite);
      expect(logs).not.toContain(secretUrl);
      expect(logs).not.toContain(secretRef);
      expect(logs).not.toContain(secretText);
      expect(logs).not.toContain(secretMcpArg);
    } finally {
      fetchSpy.mockRestore();
      for (const spy of logSpies) spy.mockRestore();
      webWs.close();
      wsA.close();
    }
  }, 15000);
});
