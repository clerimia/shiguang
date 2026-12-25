import { Hono } from "hono";
import { machinePairSchema } from "@shiguang/shared";
import {
  buildInstallPs1,
  buildInstallSh,
  MACHINE_BUNDLE_JS,
  MACHINE_BUNDLE_SHA256,
} from "../../generated/machine-bundle";
import { getHub } from "../../durable/user-hub";
import { unauthorized } from "../../lib/errors";
import type { AppEnv } from "../types";

export const machineRoutes = new Hono<AppEnv>();

const requestOrigin = (rawUrl: string): string => new URL(rawUrl).origin;

machineRoutes.get("/api/machine/bundle.mjs", () => {
  return new Response(MACHINE_BUNDLE_JS, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "X-Content-Sha256": MACHINE_BUNDLE_SHA256,
      "Cache-Control": "no-store",
    },
  });
});

machineRoutes.get("/api/machine/install.sh", (c) => {
  try {
    const script = buildInstallSh({ origin: requestOrigin(c.req.url) });
    return new Response(script, {
      status: 200,
      headers: {
        "Content-Type": "text/x-sh; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return c.json(
      {
        error: {
          code: "BAD_ORIGIN",
          message: error instanceof Error ? error.message : "无效的服务地址",
        },
      },
      400,
    );
  }
});

machineRoutes.get("/api/machine/install.ps1", (c) => {
  try {
    const script = buildInstallPs1({ origin: requestOrigin(c.req.url) });
    return new Response(script, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return c.json(
      {
        error: {
          code: "BAD_ORIGIN",
          message: error instanceof Error ? error.message : "无效的服务地址",
        },
      },
      400,
    );
  }
});

machineRoutes.post("/api/machine/pair", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = machinePairSchema.safeParse(body);
  if (!parsed.success)
    return c.json({ error: { code: "BAD_REQUEST", message: "配对码无效" } }, 400);
  const result = await getHub(c.env).redeemMachinePairing(parsed.data.pairing_code);
  return c.json(result);
});

/**
 * Outbound WebSocket endpoint for the user's personal Linux VPS Machine daemon.
 * Authenticated via `Authorization: Bearer <machineToken>` against `machine_nodes.token_hash`.
 */
machineRoutes.get("/api/machine/ws", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: { code: "UPGRADE_REQUIRED", message: "需要 WebSocket 升级请求" } }, 426);
  }
  const token = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) throw unauthorized("缺少 Machine Bearer Token");

  const hub = getHub(c.env);
  const nodeId = await hub.verifyMachineToken(token);
  if (!nodeId) throw unauthorized("Machine Token 无效或节点已禁用");

  const request = new Request(c.req.raw);
  request.headers.set("X-Machine-Node-Id", nodeId);
  return hub.fetch(request);
});
