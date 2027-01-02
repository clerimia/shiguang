import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  machineInstallationSchema,
  machineInstallationStatusSchema,
  machinePairingSchema,
  machineTokenRotateResponseSchema,
  type MachineInstallation,
} from "@shiguang/shared";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;
const devices = "/api/settings/capabilities/machines";
const installations = `${devices}/installations`;
let cookie: string;

beforeEach(async () => {
  await reset();
  cookie = `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
});

const request = (path: string, method = "GET", body?: unknown, headers = {}) =>
  app.request(
    path,
    {
      method,
      headers: {
        ...(path.startsWith("/api/settings/") ? { cookie } : {}),
        "content-type": "application/json",
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
    bindings,
  );

const create = async (role: MachineInstallation["role"]) => {
  const res = await request(installations, "POST", { role });
  expect(res.status).toBe(201);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  return machineInstallationSchema.parse(await res.json());
};
const status = async ({ id }: MachineInstallation) => {
  const res = await request(`${installations}/${id}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  return machineInstallationStatusSchema.parse(await res.json());
};

const progress = ({ pairing_code }: MachineInstallation, stage: string) =>
  request("/api/machine/progress", "POST", { pairing_code, stage });
const pair = ({ pairing_code }: { pairing_code: string }, hostname?: string) =>
  request("/api/machine/pair", "POST", { pairing_code, hostname });

type Credentials = { node_id: string; token: string; ws_path: string };
const redeem = async (code: { pairing_code: string }, hostname?: string) => {
  const res = await pair(code, hostname);
  expect(res.status).toBe(200);
  const data = (await res.json()) as Credentials;
  expect(data).toEqual({
    node_id: expect.any(String),
    token: expect.stringMatching(/^sgm_/),
    ws_path: "/api/machine/ws",
  });
  return data;
};
const upgrade = ({ token, ws_path }: Credentials) =>
  request(ws_path, "GET", undefined, { Authorization: `Bearer ${token}`, Upgrade: "websocket" });
const connect = async (credentials: Credentials) => {
  const response = await upgrade(credentials);
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  return ws;
};
const hello = (ws: WebSocket, capabilities = ["stat"]) =>
  ws.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      hostname: "daemon",
      platform: "linux",
      nodeVersion: "1.0",
      workspace: "/work",
      capabilities,
    }),
  );
const testMachine = async (node_id?: string) =>
  (
    await request("/api/settings/capabilities/test", "POST", { capability: "machine", node_id })
  ).json();

describe("Machine onboarding", () => {
  it("keeps existing Companions explicit and cancels an in-flight probe on disconnect", async () => {
    // P0 has no public creation path for an existing Companion.
    await runInDurableObject(getHub(bindings), async (_hub, state) => {
      state.storage.sql
        .exec(`INSERT INTO machine_nodes (id,name,role,token_hash,created_at,updated_at)
        VALUES ('laptop','Laptop','companion','',1,1)`);
    });
    const laptop = `${devices}/laptop`;
    const reissue = machinePairingSchema.parse(
      await (await request(`${laptop}/pairing`, "POST")).json(),
    );
    const credentials = await redeem(reissue, "Laptop-new");
    const ws = await connect(credentials);
    hello(ws);
    await expect
      .poll(async () => (await getHub(bindings).listMachineNodes())[0]?.status)
      .toBe("online");
    expect(await (await request(devices)).json()).toMatchObject({
      items: [
        { role: "companion", is_default: false, name: "Laptop", trust_mode: "confirm_high_risk" },
      ],
    });
    for (const role of ["primary", "server"]) {
      expect((await request(laptop, "PATCH", { role })).status).toBe(400);
    }
    expect(await testMachine()).toMatchObject({ ok: false });
    const issued = new Promise<void>((resolve) =>
      ws.addEventListener("message", () => resolve(), { once: true }),
    );
    const probe = testMachine(credentials.node_id);
    await issued;
    expect((await request(laptop, "PATCH", { enabled: false })).status).toBe(200);
    expect(await probe).toMatchObject({ ok: false, error: expect.stringContaining("断开") });
  });

  it("reissues only the latest code, revoking the old socket and token only on redemption", async () => {
    const session = await create("primary");
    const first = await redeem(session, "original");
    const ws = await connect(first);
    hello(ws);
    await expect.poll(async () => (await status(session)).stage).toBe("online");
    const reissue = async () =>
      machinePairingSchema.parse(
        await (await request(`${devices}/${first.node_id}/pairing`, "POST")).json(),
      );
    const stale = await reissue();
    const fresh = await reissue();
    expect((await pair(stale)).status).toBe(409);
    expect((await status(session)).stage).toBe("online");
    expect(await getHub(bindings).verifyMachineToken(first.token)).toBe(first.node_id);
    const second = await redeem(fresh, "different");
    expect(second.node_id).toBe(first.node_id);
    expect((await status(session)).stage).toBe("paired");
    expect((await upgrade(first)).status).toBe(401);
    expect((await pair(fresh)).status).toBe(409);
    expect(await (await request(devices)).json()).toMatchObject({
      items: [{ name: "original", status: "offline" }],
    });
    const next = await connect(second);
    hello(next);
    await expect.poll(async () => (await status(session)).stage).toBe("online");
    const pending = await reissue();
    const rotation = await request(`${devices}/${first.node_id}/rotate-token`, "POST");
    const rotated = machineTokenRotateResponseSchema.parse(await rotation.json());
    expect(rotated.node.status).toBe("offline");
    expect((await upgrade(second)).status).toBe(401);
    expect((await pair(pending)).status).toBe(409);
    const third = { ...first, token: rotated.plain_token };
    const current = await connect(third);
    hello(current);
    await expect.poll(async () => (await status(session)).stage).toBe("online");
    const code = await reissue();
    const url = `${devices}/${first.node_id}`;
    expect(await (await request(url, "PATCH", { enabled: false })).json()).toMatchObject({
      enabled: false,
      is_default: false,
      status: "offline",
    });
    expect((await upgrade(third)).status).toBe(401);
    expect((await request(installations, "POST", { role: "primary" })).status).toBe(409);
    expect(await (await request(url, "PATCH", { enabled: true })).json()).toMatchObject({
      is_default: true,
      status: "offline",
    });
    expect((await pair(code)).status).toBe(409);
    const final = await connect(third);
    hello(final);
    await expect.poll(async () => (await status(session)).stage).toBe("online");
    const revoked = await reissue();
    expect((await request(url, "DELETE")).status).toBe(200);
    expect((await upgrade(third)).status).toBe(401);
    expect((await pair(revoked)).status).toBe(409);
    expect(await (await request(devices)).json()).toEqual({ items: [] });
  });

  it("waits for hello, probes only the requested ID and never implicitly borrows a server", async () => {
    const session = await create("server");
    const server = await redeem(session);
    const ws = await connect(server);
    const calls: unknown[] = [];
    ws.addEventListener("message", ({ data }) => {
      const rpc = JSON.parse(String(data));
      calls.push(rpc);
      ws.send(
        JSON.stringify({
          type: "rpc_response",
          id: rpc.id,
          method: "stat",
          ok: true,
          result: {
            path: ".",
            exists: true,
            kind: "dir",
            sizeBytes: 0,
            mode: null,
            modifiedAt: null,
          },
        }),
      );
    });
    expect((await status(session)).stage).toBe("paired");
    expect(await testMachine(server.node_id)).toMatchObject({ ok: false });
    hello(ws);
    await expect.poll(async () => (await status(session)).stage).toBe("online");
    expect(await testMachine()).toMatchObject({ ok: false });
    expect(await testMachine(server.node_id)).toMatchObject({ ok: true });
    const home = await redeem(await create("primary"));
    expect(await testMachine()).toMatchObject({ ok: false });
    const homeWs = await connect(home);
    hello(homeWs, ["list"]);
    await expect.poll(async () => (await getHub(bindings).getMachineNode())?.status).toBe("online");
    expect(await testMachine()).toMatchObject({ ok: false });
    expect(await testMachine(home.node_id)).toMatchObject({ ok: false });
    expect(await testMachine("missing")).toMatchObject({ ok: false });
    expect(calls).toEqual([
      expect.objectContaining({ type: "rpc_request", method: "stat", params: { path: "." } }),
    ]);
    expect(
      (await request(`${devices}/${server.node_id}`, "PATCH", { role: "primary" })).status,
    ).toBe(200);
    expect(await testMachine()).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
    expect(
      (await request(`${devices}/${server.node_id}`, "PATCH", { role: "server" })).status,
    ).toBe(200);
    expect(await testMachine()).toMatchObject({ ok: false });
    expect(await (await request("/api/settings/capabilities/machine")).json()).toEqual({
      machine: null,
    });
    homeWs.close();
    ws.close();
    await expect.poll(async () => (await status(session)).stage).toBe("paired");
  });
  it("blocks legacy creation, default overrides and direct Companion conversion", async () => {
    for (const legacy of [{ quiet_mode: true }, { focus_areas: [] }]) {
      expect((await request(installations, "POST", { role: "server", ...legacy })).status).toBe(
        400,
      );
    }
    const session = await create("server");
    const { node_id } = (await (await pair(session)).json()) as { node_id: string };
    expect((await request(devices, "POST", { name: "Legacy", role: "primary" })).status).toBe(410);
    expect((await request("/api/settings/capabilities/machine/rotate-token", "POST")).status).toBe(
      404,
    );
    expect(
      (await request("/api/settings/capabilities/machine", "PATCH", { name: "Home" })).status,
    ).toBe(404);
    for (const patch of [{ is_default: true }, { role: "companion" }]) {
      expect((await request(`${devices}/${node_id}`, "PATCH", patch)).status).toBe(400);
    }
    expect(await (await request("/api/settings/capabilities")).json()).toMatchObject({
      machine: null,
      machines: [{ id: node_id, role: "server", is_default: false }],
    });
  });

  it("allows one concurrent redemption per code and one Home across competing sessions", async () => {
    const a = await create("primary");
    const b = await create("primary");
    const responses = await Promise.all([pair(a, "MyHost"), pair(a, "MyHost"), pair(b, "MyHost")]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const winner = responses.find((r) => r.ok)!;
    expect(winner.headers.get("cache-control")).toContain("no-store");
    const { node_id } = (await winner.json()) as { node_id: string };
    const [first, second] = await Promise.all([status(a), status(b)]);
    expect([first, second]).toContainEqual(expect.objectContaining({ stage: "paired", node_id }));
    expect([first, second]).toContainEqual(
      expect.objectContaining({ stage: "failed", node_id: null }),
    );
    expect((await request(installations, "POST", { role: "primary" })).status).toBe(409);
    const server = await create("server");
    expect(
      (
        await request("/api/machine/pair", "POST", {
          pairing_code: server.pairing_code,
          url: "https://other.test",
        })
      ).status,
    ).toBe(400);
    expect((await pair(server, "myhost")).status).toBe(200);
    expect((await progress(server, "failed")).status).toBe(409);
    expect((await pair(server)).status).toBe(409);
    await getHub(bindings).advanceClock(600_000);
    expect((await status(server)).stage).toBe("paired");
    const home = expect.objectContaining({
      id: node_id,
      name: "MyHost",
      role: "primary",
      is_default: true,
      trust_mode: "autonomous",
    });
    const other = expect.objectContaining({
      name: "myhost-2",
      role: "server",
      is_default: false,
      trust_mode: "confirm_high_risk",
    });
    expect(await (await request("/api/settings/overview")).json()).toMatchObject({
      capabilities: { machine: home, machines: [home, other] },
    });
  });

  it("accepts only monotonic public progress and makes failure and expiry terminal", async () => {
    const session = await create("primary");
    const res = await progress(session, "downloading");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect((await progress(session, "checking")).status).toBe(409);
    expect((await progress(session, "online")).status).toBe(400);
    expect(
      (
        await request("/api/machine/progress", "POST", {
          pairing_code: session.pairing_code,
          stage: "verifying",
          log: "raw",
        })
      ).status,
    ).toBe(400);
    expect((await status(session)).stage).toBe("downloading");
    expect((await progress(session, "failed")).status).toBe(200);
    expect((await progress(session, "verifying")).status).toBe(409);
    expect((await pair(session)).status).toBe(409);
    const other = await create("primary");
    await getHub(bindings).advanceClock(600_000);
    expect(await status(session)).toMatchObject({ stage: "failed", error: expect.any(String) });
    expect((await progress(other, "checking")).status).toBe(409);
    expect((await pair(other)).status).toBe(409);
    expect(await (await request(devices)).json()).toEqual({ items: [] });
  });
  it("keeps the ten-minute session private and creates no device before redemption", async () => {
    expect((await request(installations, "POST", { role: "server" }, { cookie: "" })).status).toBe(
      401,
    );
    expect(
      (await request(installations, "POST", { role: "server" }, { origin: "https://other.test" }))
        .status,
    ).toBe(403);
    expect((await request(installations, "POST", { role: "companion" })).status).toBe(400);
    const session = await create("server");
    expect(session).toMatchObject({
      role: "server",
      stage: "waiting",
      error: null,
      node_id: null,
      install_sh_path: "/api/machine/install.sh",
    });
    expect(
      (await request(`${installations}/${session.id}`, "GET", undefined, { cookie: "" })).status,
    ).toBe(401);
    expect(await status(session)).toEqual({
      id: session.id,
      role: "server",
      stage: "waiting",
      expires_at: session.expires_at,
      node_id: null,
      error: null,
    });
    await getHub(bindings).advanceClock(600_000);
    expect((await status(session)).stage).toBe("expired");
    expect(await (await request(devices)).json()).toEqual({ items: [] });
  });
});
