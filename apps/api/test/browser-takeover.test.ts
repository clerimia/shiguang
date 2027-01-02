import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { settleBrowserHandoff } from "../src/durable/repos/browser-handoffs";
import { updateBrowserHandoffPart } from "../src/durable/repos/outbox";
import { compareAndSetConfig, getConfigRow } from "../src/durable/repos/settings";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  chatHistoryResponseSchema,
  machineInstallationSchema,
  machineRpcRequestSchema,
  machineViewReleaseResponseSchema,
  taskDetailSchema,
  type BrowserHandoffPart,
  type MachineRpcRequest,
} from "@shiguang/shared";
import { getHub, UserHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;
const origin = "https://local.example";
const base = "/api/settings/capabilities/machines";

function accept(res: Response) {
  expect(res.status).toBe(101);
  const socket = res.webSocket!;
  socket.binaryType = "arraybuffer";
  socket.accept();
  return socket;
}

const nextMessage = (ws: WebSocket) =>
  new Promise<string | ArrayBuffer>((resolve) =>
    ws.addEventListener("message", (event) => resolve(event.data), { once: true }),
  );

const waitClosed = (ws: WebSocket) =>
  new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.addEventListener("close", () => resolve(), { once: true });
  });

async function setupBrowserTakeover(options?: {
  capabilities?: string[];
  role?: "primary" | "server";
}) {
  const role = options?.role ?? "primary";
  const capabilities = options?.capabilities ?? ["browser", "browser.view", "view.release"];
  let cookie = `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
  const req = (path: string, body?: unknown, extraHeaders: Record<string, string> = {}) =>
    app.request(
      origin + path,
      {
        method: body !== undefined ? "POST" : "GET",
        headers: {
          origin,
          cookie,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      bindings,
    );

  const session = machineInstallationSchema.parse(
    await (await req(`${base}/installations`, { role })).json(),
  );
  const { node_id, token, ws_path } = await (
    await req("/api/machine/pair", {
      pairing_code: session.pairing_code,
      hostname: "takeover-host",
    })
  ).json<{ node_id: string; token: string; ws_path: string }>();

  const attach = (viewId?: string) =>
    app.request(
      origin + ws_path + (viewId ? `?viewId=${encodeURIComponent(viewId)}` : ""),
      { headers: { authorization: `Bearer ${token}`, upgrade: "websocket" } },
      bindings,
    );

  const ctrl = accept(await attach());
  onTestFinished(() => ctrl.close());

  const rpcCalls: MachineRpcRequest[] = [];
  const events: string[] = [];
  let held = false;
  let releaseWaiter: ((msg: MachineRpcRequest) => void) | null = null;
  let viewWaiter: ((msg: MachineRpcRequest) => void) | null = null;

  ctrl.addEventListener("message", ({ data }) => {
    const rpc = machineRpcRequestSchema.parse(JSON.parse(String(data)));
    rpcCalls.push(rpc);
    if (rpc.method === "view.release") {
      events.push("rpc:view.release");
      held = false;
      if (releaseWaiter) {
        const cb = releaseWaiter;
        releaseWaiter = null;
        cb(rpc);
        return;
      }
      ctrl.send(
        JSON.stringify({
          type: "rpc_response",
          id: rpc.id,
          ok: true,
          method: "view.release",
          result: { released: true },
        }),
      );
      return;
    }
    if (rpc.method === "browser.view") {
      events.push(`rpc:browser.view:${rpc.params.mode}:space${rpc.params.spaceId}`);
      if (viewWaiter) {
        const cb = viewWaiter;
        viewWaiter = null;
        cb(rpc);
      }
      return;
    }
    if (rpc.method === "browser") {
      events.push(`rpc:browser:${rpc.params.action}`);
      if (held && rpc.params.action !== "list") {
        ctrl.send(
          JSON.stringify({
            type: "rpc_response",
            id: rpc.id,
            ok: false,
            method: "browser",
            error: {
              code: "PERMISSION_DENIED",
              message: "user controls this device; explicit view.release required",
            },
          }),
        );
        return;
      }
      if (rpc.params.action === "handoff") held = true;
      ctrl.send(
        JSON.stringify({
          type: "rpc_response",
          id: rpc.id,
          ok: true,
          method: "browser",
          result: { text: held ? "user" : "agent" },
        }),
      );
    }
  });

  ctrl.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      hostname: "takeover-host",
      platform: "linux",
      nodeVersion: "v1.0.0",
      workspace: "/workspace",
      capabilities,
    }),
  );

  const hub = getHub(bindings);
  await expect.poll(async () => (await hub.listMachineNodes())[0]?.status).toBe("online");

  const startHandoffTask = async (spaceId: 1 | 2 = 2, snapshot = true) => {
    const directive = {
      tools: [
        { tool: "machine_browser", args: { node_id, action: "handoff", spaceId } },
        ...(snapshot
          ? [{ tool: "machine_browser", args: { node_id, action: "snapshot", spaceId } }]
          : []),
      ],
      report: {
        kind: "success",
        summary: "登录后继续完成操作",
        user_facing_message: "已继续并完成任务",
      },
    };
    const res = await req("/api/tasks", {
      kind: "one_off",
      ...(role === "server" ? { authorized_machine_id: node_id } : {}),
      title: "扫码登录任务",
      source_artifact_refs: [],
      prompt: `[mock]${JSON.stringify(directive)}`,
    });
    expect(res.status).toBe(201);
    const { id } = await res.json<{ id: string }>();
    return id;
  };

  const getHandoffPart = async (channel: "chat" | "task", taskId: string) => {
    if (channel === "chat") {
      const history = chatHistoryResponseSchema.parse(
        await (await req("/api/chat/history")).json(),
      );
      return history.messages
        .flatMap((m) => m.parts)
        .find((p): p is BrowserHandoffPart => p.type === "browser_handoff" && p.task_id === taskId);
    }
    const detail = taskDetailSchema.parse(await (await req(`/api/tasks/${taskId}`)).json());
    return detail.messages
      .flatMap((m) => m.parts)
      .find((p): p is BrowserHandoffPart => p.type === "browser_handoff");
  };

  const openView = async (mode: "observe" | "control", space: "1" | "2" = "2") => {
    const viewCmd = new Promise<MachineRpcRequest>((resolve) => {
      viewWaiter = resolve;
    });
    const res = await app.request(
      `${origin}${base}/${node_id}/view?kind=browser&mode=${mode}&space=${space}`,
      { headers: { origin, cookie, upgrade: "websocket" } },
      bindings,
    );
    const owner = accept(res);
    const cmd = await viewCmd;
    if (cmd.method !== "browser.view") throw new Error("expected browser.view");
    const device = accept(await attach(cmd.params.viewId));
    ctrl.send(
      JSON.stringify({
        type: "rpc_response",
        id: cmd.id,
        ok: true,
        method: "browser.view",
        result: { opened: true },
      }),
    );
    return { owner, device, viewId: cmd.params.viewId };
  };

  const waitRelease = () =>
    new Promise<MachineRpcRequest>((resolve) => {
      releaseWaiter = resolve;
    });

  return {
    node_id,
    hub,
    ctrl,
    rpcCalls,
    events,
    req,
    attach,
    startHandoffTask,
    getHandoffPart,
    openView,
    waitRelease,
    isHeld: () => held,
    getCookie: () => cookie,
    setCookie: (next: string) => {
      cookie = next;
    },
  };
}

describe("Browser human takeover closed loop (#41)", () => {
  beforeEach(async () => {
    await reset();
  });

  it("parks task on handoff, posts browser_handoff card without desktop.open, keeps observe read-only, closes input before release, and resumes exactly once", async () => {
    const ctx = await setupBrowserTakeover({
      capabilities: ["browser", "browser.view", "view.release"],
    });
    const taskId = await ctx.startHandoffTask(2);

    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status, { timeout: 5000 })
      .toBe("waiting");
    const chatPart = (await ctx.getHandoffPart("chat", taskId))!;
    const taskPart = (await ctx.getHandoffPart("task", taskId))!;
    expect(chatPart).toMatchObject({
      type: "browser_handoff",
      handoff_id: taskPart.handoff_id,
      node_id: ctx.node_id,
      space_id: 2,
      can_view: true,
      can_release: true,
      status: "waiting",
    });

    const detail = taskDetailSchema.parse(await (await ctx.req(`/api/tasks/${taskId}`)).json());
    expect(detail.task.status).toBe("waiting");
    expect(ctx.isHeld()).toBe(true);

    // 1. Read-only observe rejects owner input and closes without forwarding.
    const observe = await ctx.openView("observe", "2");
    const jpeg = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
    const obsFrame = nextMessage(observe.owner);
    observe.device.send(jpeg.buffer);
    expect(new Uint8Array((await obsFrame) as ArrayBuffer)).toEqual(jpeg);
    let observeInputLeaked = false;
    observe.device.addEventListener("message", () => {
      observeInputLeaked = true;
    });
    const observeClosed = waitClosed(observe.device);
    observe.owner.send(JSON.stringify({ type: "text", text: "secret-otp-999999" }));
    await observeClosed;
    expect(observeInputLeaked).toBe(false);
    // Closing/disconnecting view does NOT release the device or resume the task.
    expect(ctx.isHeld()).toBe(true);
    expect(ctx.events.filter((e) => e === "rpc:view.release")).toEqual([]);
    expect((await ctx.getHandoffPart("chat", taskId))?.status).toBe("waiting");

    // 2. Re-entering requires same-origin auth and opens target browser tab only (no desktop.open).
    const unauth = await app.request(
      `${origin}${base}/${ctx.node_id}/view?kind=browser&mode=control&space=2`,
      { headers: { upgrade: "websocket" } },
      bindings,
    );
    expect(unauth.status).toBe(401);
    const crossOrigin = await app.request(
      `${origin}${base}/${ctx.node_id}/view?kind=browser&mode=control&space=2`,
      {
        headers: { origin: "https://other.example", cookie: ctx.getCookie(), upgrade: "websocket" },
      },
      bindings,
    );
    expect(crossOrigin.status).toBe(403);

    const control = await ctx.openView("control", "2");
    const inputPayload = JSON.stringify({ type: "text", text: "secret-password-xyz" });
    const relayedInput = nextMessage(control.device);
    control.owner.send(inputPayload);
    expect(await relayedInput).toBe(inputPayload);
    const frameMsg = nextMessage(control.owner);
    control.device.send(jpeg.buffer);
    expect(new Uint8Array((await frameMsg) as ArrayBuffer)).toEqual(jpeg);

    // 3. Explicit release stops human input FIRST, then calls view.release, then resumes once.
    const ownerClosed = waitClosed(control.owner);
    const deviceClosed = waitClosed(control.device);
    ownerClosed.then(() => ctx.events.push("ws:owner.closed"));
    deviceClosed.then(() => ctx.events.push("ws:device.closed"));

    const releasePromise = ctx.waitRelease();
    const releaseResPromise = ctx.req(`${base}/${ctx.node_id}/release`, {
      handoff_id: chatPart.handoff_id,
    });
    const releaseRpc = await releasePromise;
    await Promise.all([ownerClosed, deviceClosed]);
    // Input socket MUST be closed before releasing lock.
    expect(control.owner.readyState).not.toBe(WebSocket.OPEN);
    ctx.ctrl.send(
      JSON.stringify({
        type: "rpc_response",
        id: releaseRpc.id,
        ok: true,
        method: "view.release",
        result: { released: true },
      }),
    );
    const releaseRes = await releaseResPromise;
    expect(releaseRes.status).toBe(200);
    expect(machineViewReleaseResponseSchema.parse(await releaseRes.json())).toEqual({
      released: true,
      resumed_handoff_ids: [chatPart.handoff_id],
    });

    // Wait for parked task to resume and finish.
    await expect
      .poll(
        async () =>
          taskDetailSchema.parse(await (await ctx.req(`/api/tasks/${taskId}`)).json()).task.status,
        { timeout: 5000 },
      )
      .toBe("done");

    // Handoff card updated to released, handoff RPC was NOT re-sent, and sensitive text never persisted.
    expect((await ctx.getHandoffPart("chat", taskId))?.status).toBe("released");
    expect(ctx.events.filter((e) => e === "rpc:browser:handoff")).toHaveLength(1);
    expect(ctx.events.filter((e) => e === "rpc:browser:snapshot")).toHaveLength(1);

    const historyText = JSON.stringify(await (await ctx.req("/api/chat/history")).json());
    const taskText = JSON.stringify(await (await ctx.req(`/api/tasks/${taskId}`)).json());
    expect(historyText).not.toContain("secret-otp-999999");
    expect(historyText).not.toContain("secret-password-xyz");
    expect(taskText).not.toContain("secret-otp-999999");
    expect(taskText).not.toContain("secret-password-xyz");

    // A delayed duplicate must not release a newer lock on the same device.
    const releases = ctx.events.filter((event) => event === "rpc:view.release").length;
    const dupRes = await ctx.req(`${base}/${ctx.node_id}/release`, {
      handoff_id: chatPart.handoff_id,
    });
    expect(dupRes.status).toBe(200);
    expect(ctx.events.filter((event) => event === "rpc:view.release")).toHaveLength(releases);
    expect(machineViewReleaseResponseSchema.parse(await dupRes.json())).toEqual({
      released: true,
      resumed_handoff_ids: [],
    });
    expect(ctx.events.filter((e) => e === "rpc:browser:snapshot")).toHaveLength(1);
  }, 15000);

  it("finishes a release committed before interruption without repeating the device RPC", async () => {
    const ctx = await setupBrowserTakeover();
    const taskId = await ctx.startHandoffTask(1, false);
    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status)
      .toBe("waiting");
    const part = (await ctx.getHandoffPart("chat", taskId))!;
    await runInDurableObject(ctx.hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await settleBrowserHandoff(
        {
          config: { getConfigRow, compareAndSetConfig },
          syncBrowserHandoffPart: updateBrowserHandoffPart,
        },
        db,
        part.handoff_id,
        "released",
        Date.now(),
      );
      const restarted = new UserHub(state, bindings);
      await restarted.bootstrap();
      await expect
        .poll(async () => (await restarted.taskDetail(taskId))?.task.status, { timeout: 5000 })
        .toBe("done");
    });
    expect(ctx.events.filter((event) => event === "rpc:view.release")).toHaveLength(0);
    expect(ctx.events.filter((event) => event === "rpc:browser:handoff")).toHaveLength(1);
  }, 15000);

  it("closes view on logout without auto-releasing or resuming, and requires re-auth to re-enter", async () => {
    const ctx = await setupBrowserTakeover();
    const taskId = await ctx.startHandoffTask(1);
    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status, { timeout: 5000 })
      .toBe("waiting");
    const { owner, device } = await ctx.openView("control", "1");
    const closed = Promise.all([waitClosed(owner), waitClosed(device)]);

    const oldCookie = ctx.getCookie();
    const nextVer = await ctx.hub.revokeAllSessions();
    await closed;
    expect(ctx.isHeld()).toBe(true);
    expect(ctx.events.filter((e) => e === "rpc:view.release")).toEqual([]);

    // Old cookie cannot re-open view or read history.
    const rejected = await app.request(
      `${origin}${base}/${ctx.node_id}/view?kind=browser&mode=observe&space=1`,
      { headers: { origin, cookie: oldCookie, upgrade: "websocket" } },
      bindings,
    );
    expect(rejected.status).toBe(401);
    expect((await ctx.req("/api/chat/history")).status).toBe(401);

    // Re-authenticated session can inspect waiting card, re-open view, and explicitly release.
    ctx.setCookie(
      `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, nextVer)}`,
    );
    expect((await ctx.getHandoffPart("chat", taskId))?.status).toBe("waiting");
    const reopened = await ctx.openView("observe", "1");
    expect(reopened.owner.readyState).toBe(WebSocket.OPEN);
    reopened.owner.close();
    reopened.device.close();
  }, 15000);

  it("never resumes a cancelled task when release is called afterwards", async () => {
    const ctx = await setupBrowserTakeover();
    const taskId = await ctx.startHandoffTask(1);
    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status, { timeout: 5000 })
      .toBe("waiting");
    const part = (await ctx.getHandoffPart("chat", taskId))!;

    const cancelRes = await ctx.req(`/api/tasks/${taskId}/cancel`, {});
    expect(cancelRes.status).toBe(200);
    expect((await ctx.getHandoffPart("chat", taskId))?.status).toBe("cancelled");

    const releaseRes = await ctx.req(`${base}/${ctx.node_id}/release`, {
      handoff_id: part.handoff_id,
    });
    expect(releaseRes.status).toBe(200);
    expect(machineViewReleaseResponseSchema.parse(await releaseRes.json())).toEqual({
      released: true,
      resumed_handoff_ids: [],
    });
    const detail = taskDetailSchema.parse(await (await ctx.req(`/api/tasks/${taskId}`)).json());
    expect(detail.task.status).toBe("cancelled");
    expect(ctx.events.filter((e) => e === "rpc:browser:snapshot")).toEqual([]);
  }, 15000);

  it("expires waiting handoffs via alarm and never resumes them on late release", async () => {
    const ctx = await setupBrowserTakeover();
    const taskId = await ctx.startHandoffTask(1);
    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status, { timeout: 5000 })
      .toBe("waiting");
    const part = (await ctx.getHandoffPart("chat", taskId))!;

    await ctx.hub.advanceClock(31 * 60_000);
    await runDurableObjectAlarm(ctx.hub);

    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status, { timeout: 5000 })
      .toBe("expired");
    await expect
      .poll(
        async () =>
          taskDetailSchema.parse(await (await ctx.req(`/api/tasks/${taskId}`)).json()).task.status,
        { timeout: 5000 },
      )
      .not.toBe("waiting");

    // Any automation attempted while locked after expiry must fail closed, and late release resumes nothing.
    const beforeRelease = taskDetailSchema.parse(
      await (await ctx.req(`/api/tasks/${taskId}`)).json(),
    );
    expect(beforeRelease.latest_steps).toContainEqual(
      expect.objectContaining({
        step_name: "machine_browser",
        status: "failed",
        detail: expect.stringContaining("已过期"),
      }),
    );
    const snapshotsBeforeRelease = ctx.events.filter((e) => e === "rpc:browser:snapshot").length;
    for (const step of beforeRelease.latest_steps.filter(
      (s) => s.step_name === "machine_browser" && s.status === "done",
    )) {
      throw new Error(`Unexpected successful browser step after expiry: ${JSON.stringify(step)}`);
    }

    const releaseRes = await ctx.req(`${base}/${ctx.node_id}/release`, {
      handoff_id: part.handoff_id,
    });
    expect(releaseRes.status).toBe(200);
    expect(machineViewReleaseResponseSchema.parse(await releaseRes.json())).toEqual({
      released: true,
      resumed_handoff_ids: [],
    });
    expect(ctx.events.filter((e) => e === "rpc:browser:snapshot")).toHaveLength(
      snapshotsBeforeRelease,
    );
  }, 15000);

  it("supports handoff and release without browser.view or desktop.open", async () => {
    const ctx = await setupBrowserTakeover({
      capabilities: ["browser", "view.release"],
    });
    const taskId = await ctx.startHandoffTask(1);
    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status, { timeout: 5000 })
      .toBe("waiting");
    const part = (await ctx.getHandoffPart("chat", taskId))!;
    expect(part.can_view).toBe(false);
    expect(part.can_release).toBe(true);

    const releaseRes = await ctx.req(`${base}/${ctx.node_id}/release`, {});
    expect(releaseRes.status).toBe(200);
    expect(machineViewReleaseResponseSchema.parse(await releaseRes.json())).toEqual({
      released: true,
      resumed_handoff_ids: [part.handoff_id],
    });
    await expect
      .poll(
        async () =>
          taskDetailSchema.parse(await (await ctx.req(`/api/tasks/${taskId}`)).json()).task.status,
        { timeout: 5000 },
      )
      .toBe("done");
  }, 15000);

  it("rejects mismatched handoff_id on release without resuming unrelated handoffs", async () => {
    const ctx = await setupBrowserTakeover();
    const taskId = await ctx.startHandoffTask(1);
    await expect
      .poll(async () => (await ctx.getHandoffPart("chat", taskId))?.status, { timeout: 5000 })
      .toBe("waiting");
    const badRes = await ctx.req(`${base}/${ctx.node_id}/release`, {
      handoff_id: "bh_nonexistent",
    });
    expect(badRes.status).toBe(404);
    expect((await ctx.getHandoffPart("chat", taskId))?.status).toBe("waiting");
    expect(ctx.isHeld()).toBe(true);
  }, 15000);
});
