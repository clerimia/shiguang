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
