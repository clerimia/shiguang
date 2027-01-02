import { env, reset } from "cloudflare:test";
import { beforeEach, describe, it, expect } from "vitest";
import {
  machineInstallationSchema,
  machineRpcRequestSchema,
  type MachineRpcRequest,
} from "@shiguang/shared";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import { app } from "../src/http/app";
import type { Env } from "../src/env";
import { getHub } from "../src/durable/user-hub";

const bindings = env as unknown as Env;
const origin = "https://local.example";
const base = "/api/settings/capabilities/machines";
let cookie: string;
beforeEach(async () => {
  await reset();
  cookie = `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
});
const post = (path: string, body: unknown) =>
  app.request(
    origin + path,
    {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    bindings,
  );
function accept(res: Response) {
  expect(res.status).toBe(101);
  const socket = res.webSocket!;
  socket.binaryType = "arraybuffer";
  socket.accept();
  return socket;
}
const next = (ws: WebSocket) =>
  new Promise<string | ArrayBuffer>((resolve) =>
    ws.addEventListener("message", (e) => resolve(e.data), { once: true }),
  );
async function fixture(
  capabilities = ["maintenance", "browser", "browser.view", "desktop.open", "view.release"],
) {
  const session = machineInstallationSchema.parse(
    await (await post(`${base}/installations`, { role: "server" })).json(),
  );
  const { node_id, token, ws_path } = await (
    await post("/api/machine/pair", { pairing_code: session.pairing_code })
  ).json<{ node_id: string; token: string; ws_path: string }>();
  const path = base + "/" + node_id;
  const attach = (viewId?: string) =>
    app.request(
      origin + ws_path + (viewId ? "?viewId=" + viewId : ""),
      { headers: { authorization: `Bearer ${token}`, upgrade: "websocket" } },
      bindings,
    );
  const ctrl = accept(await attach());
  ctrl.send(
    JSON.stringify({
      type: "hello",
      hostname: "test",
      platform: "linux",
      nodeVersion: "v1.0.0",
      workspace: "/w",
      protocolVersion: 2,
      capabilities,
      autoUpdate: true,
    }),
  );
  const current = async () =>
    (await getHub(bindings).listMachineNodes()).find((n) => n.id === node_id);
  await expect.poll(current).toMatchObject({ auto_update: true, status: "online" });
  function reply(msg: MachineRpcRequest, result: unknown) {
    ctrl.send(
      JSON.stringify({ type: "rpc_response", ok: true, id: msg.id, method: msg.method, result }),
    );
  }
  const view = (query: string, headers: Record<string, string> = { origin }) =>
    app.request(
      origin + path + "/view?" + query,
      { headers: { cookie, upgrade: "websocket", ...headers } },
      bindings,
    );
  const rpc = async () => machineRpcRequestSchema.parse(JSON.parse(String(await next(ctrl))));
  return { ctrl, node_id, path, current, attach, view, reply, rpc };
}

describe("Owner-only machine controls", () => {
  it("never exposes a release key or accepts an arbitrary release source", async () => {
    const url = origin + "/api/machine/release?baseUrl=https://untrusted.example";
    expect((await app.request(url, {}, bindings)).status).toBe(503);
    const res = await app.request(
      url,
      {},
      {
        ...bindings,
        MACHINE_RELEASE_PUBLIC_KEY: "-----BEGIN PUBLIC KEY-----\nQUJD\n-----END PUBLIC KEY-----",
        MACHINE_RELEASE_VERSION: "v1.2.3",
        MACHINE_RELEASE_BASE_URL: "https://release.example/v1.2.3",
      },
    );
    expect(await res.json()).toEqual({
      version: "v1.2.3",
      baseUrl: "https://release.example/v1.2.3",
    });
  });

  it("accepts an upgraded client hello and ignores unknown future capabilities on a rolled-back server", async () => {
    const session = machineInstallationSchema.parse(
      await (await post(`${base}/installations`, { role: "server" })).json(),
    );
    const { node_id, token, ws_path } = await (
      await post("/api/machine/pair", { pairing_code: session.pairing_code })
    ).json<{ node_id: string; token: string; ws_path: string }>();
    const ctrl = accept(
      await app.request(
        origin + ws_path,
        { headers: { authorization: `Bearer ${token}`, upgrade: "websocket" } },
        bindings,
      ),
    );
    ctrl.send(
      JSON.stringify({
        type: "hello",
        hostname: "upgraded-host",
        platform: "linux",
        nodeVersion: "v0.3.0",
        workspace: "/w",
        protocolVersion: 2,
        capabilities: ["stat", "maintenance", "future.method"],
        autoUpdate: true,
        futureClientFlag: true,
      }),
    );
    const current = async () =>
      (await getHub(bindings).listMachineNodes()).find((n) => n.id === node_id);
    await expect.poll(current).toMatchObject({
      status: "online",
      node_version: "v0.3.0",
      protocol_version: 2,
      capabilities: ["stat", "maintenance"],
      auto_update: true,
    });
    ctrl.close();
  });
  it("requires matching confirmation and an authenticated acknowledgement to retire the exact node", async () => {
    const { path, current, node_id, reply, rpc, attach } = await fixture();
    const request = (action: string, confirm?: string) =>
      post(path + "/maintenance", { action, confirm });
    expect((await request("uninstall", "other")).status).toBe(400);
    expect((await request("exec")).status).toBe(400);
    for (const action of ["disable_updates", "enable_updates", "update", "uninstall"]) {
      const pending = rpc();
      const response = request(action, node_id);
      const msg = await pending;
      expect(msg.method).toBe("maintenance");
      expect(msg.params).toEqual({ action });
      expect(await current()).toBeDefined();
      reply(msg, { accepted: true });
      expect((await response).status).toBe(202);
      if (action.endsWith("updates"))
        expect((await current())?.auto_update).toBe(action === "enable_updates");
    }
    expect(await current()).toBeUndefined();
    expect((await attach()).status).toBe(401);
  });
  it("does not process browser controls as shell commands or implicit handback", async () => {
    const { path, ctrl, reply, rpc } = await fixture();
    expect((await post(path + "/browser", { action: "resume" })).status).toBe(400);
    expect(
      (await post(path + "/browser", { action: "open", url: "file:///etc/hosts" })).status,
    ).toBe(400);
    const pending = rpc();
    const result = post(path + "/browser", { action: "snapshot", spaceId: 1 });
    const msg = await pending;
    expect(msg.method).toBe("browser");
    reply(msg, { text: "ready" });
    expect(await (await result).json()).toEqual({ text: "ready" });
    ctrl.close();
  });
  it.each([
    { action: "handoff", release: false, status: 400 },
    { action: "snapshot", release: false, status: 200 },
    { action: "handoff", release: true, status: 200 },
  ])(
    "checks browser $action with view.release=$release before dispatch",
    async ({ action, release, status }) => {
      const capabilities = ["maintenance", "browser", release ? "view.release" : "browser.view"];
      const { path, ctrl, reply } = await fixture(capabilities);
      const calls: MachineRpcRequest[] = [];
      ctrl.addEventListener("message", ({ data }) => {
        const msg = machineRpcRequestSchema.parse(JSON.parse(String(data)));
        calls.push(msg);
        reply(msg, { text: "ready" });
      });
      const res = await post(path + "/browser", { action });
      ctrl.close();
      expect(res.status).toBe(status);
      if (status === 400) {
        expect(calls).toEqual([]);
        expect(await res.json()).toMatchObject({
          error: { code: "BAD_REQUEST", message: expect.stringContaining("view.release") },
        });
      } else {
        expect(calls).toMatchObject([{ method: "browser", params: { action } }]);
      }
    },
  );
  it.each(["logout", "disconnect", "bad-input", "bad-image"])(
    "closes both view endpoints on %s",
    async (reason) => {
      const { ctrl, view, attach, rpc, reply } = await fixture();
      const cmd = rpc();
      const owner = accept(await view("kind=browser&mode=control&space=2"));
      const msg = await cmd;
      if (msg.method !== "browser.view") throw Error("unexpected RPC");
      expect(msg.params.spaceId).toBe(2);
      const device = accept(await attach(msg.params.viewId));
      const closed = Promise.all(
        [device, owner].map(
          (socket) =>
            new Promise<void>((resolve) => socket.addEventListener("close", () => resolve())),
        ),
      );
      reply(msg, { opened: true });
      const image = next(owner);
      device.send(new Uint8Array([255, 216, 1, 255, 217]).buffer);
      await image;
      let forwarded = false;
      device.addEventListener("message", () => {
        forwarded = true;
      });
      if (reason === "logout") await getHub(bindings).revokeAllSessions();
      if (reason === "disconnect") ctrl.close();
      if (reason === "bad-input") owner.send(JSON.stringify({ type: "click", x: -1, y: 1 }));
      if (reason === "bad-image") device.send("not an image");
      await closed;
      expect(forwarded).toBe(false);
      expect((await attach(msg.params.viewId)).status).toBe(403);
      ctrl.close();
    },
  );
  it.each(["observe", "control"])(
    "relays JPEG only within an authenticated %s view",
    async (mode) => {
      const { path, ctrl, view, attach, rpc, reply } = await fixture();
      const kind = mode === "observe" ? "browser" : "desktop";
      const query = `kind=${kind}&mode=${mode}&space=1`;
      expect((await view(query, {})).status).toBe(403);
      expect((await view(query, { origin: "https://other.example" })).status).toBe(403);
      expect((await view("kind=browser&mode=unexpected")).status).toBe(400);
      const cmd = rpc();
      const owner = accept(await view(query));
      const msg = await cmd;
      if (msg.method !== "browser.view" && msg.method !== "desktop.open")
        throw Error("unexpected RPC");
      expect(msg.method).toBe(kind === "browser" ? "browser.view" : "desktop.open");
      expect(msg.params.mode).toBe(mode);
      const { viewId } = msg.params;
      expect((await view(query)).status).toBe(409);
      expect((await attach("view_wrong")).status).toBe(403);
      const device = accept(await attach(viewId));
      reply(msg, { opened: true });
      expect((await attach(viewId)).status).toBe(403);
      const jpeg = new Uint8Array([255, 216, 1, 2, 255, 217]);
      const image = next(owner);
      device.send(jpeg.buffer);
      expect(new Uint8Array((await image) as ArrayBuffer)).toEqual(jpeg);
      const input = JSON.stringify({ type: "click", x: 0.5, y: 0.45 });
      if (mode === "observe") {
        let received = false;
        device.addEventListener("message", () => {
          received = true;
        });
        const closed = new Promise<void>((resolve) =>
          device.addEventListener("close", () => resolve()),
        );
        owner.send(input);
        await closed;
        expect(received).toBe(false);
      } else {
        const forwarded = next(device);
        owner.send(input);
        expect(await forwarded).toBe(input);
        const release = rpc();
        const response = post(path + "/release", {});
        const message = await release;
        expect(message.method).toBe("view.release");
        reply(message, { released: true });
        expect((await response).status).toBe(200);
      }
      owner.close();
      device.close();
      ctrl.close();
    },
  );
});
