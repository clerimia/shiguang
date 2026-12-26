import { Hono } from "hono";
import {
  machineInstallationProgressSchema,
  machinePairSchema,
  machineReleaseSchema,
} from "@shiguang/shared";
import {
  buildInstallPs1,
  buildInstallSh,
  MACHINE_BUNDLE_JS,
  MACHINE_BUNDLE_SHA256,
} from "../../generated/machine-bundle";
import { getHub } from "../../durable/user-hub";
import { conflict, unauthorized } from "../../lib/errors";
import { buildLinuxInstaller } from "../../services/machine-installer";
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

machineRoutes.on("GET", ["/api/machine/install-linux.sh", "/api/machine/release"], (c) => {
  const version = c.env.MACHINE_RELEASE_VERSION;
  const publicKey = c.env.MACHINE_RELEASE_PUBLIC_KEY?.replaceAll("\\n", "\n");
  c.header("Cache-Control", "no-store");
  if (version && publicKey) {
    try {
      const baseUrl =
        c.env.MACHINE_RELEASE_BASE_URL ??
        `https://github.com/clerimia/shiguang/releases/download/machine-${version}`;
      const release = machineReleaseSchema.parse({ version, baseUrl });
      const script = buildLinuxInstaller({
        origin: requestOrigin(c.req.url),
        version,
        baseUrl,
        publicKey,
      });
      if (c.req.path === "/api/machine/release") return c.json(release);
      return c.body(script, 200, {
        "Content-Type": "text/x-sh; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      });
    } catch {
      // Do not reflect the configured release URL or key into the error response.
    }
  }
  return c.json(
    { error: { code: "RELEASE_UNAVAILABLE", message: "尚未配置可验证的 Linux 安装包" } },
    503,
  );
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

machineRoutes.post("/api/machine/progress", async (c) => {
  const parsed = machineInstallationProgressSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json({ error: { code: "BAD_REQUEST", message: "安装进度无效" } }, 400);
  const accepted = await getHub(c.env).reportMachineProgress(parsed.data);
  if (!accepted) throw conflict("配对码或进度已失效");
  return c.json({ ok: true });
});

machineRoutes.post("/api/machine/pair", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = machinePairSchema.safeParse(body);
  if (!parsed.success)
    return c.json({ error: { code: "BAD_REQUEST", message: "配对码无效" } }, 400);
  const result = await getHub(c.env).redeemMachinePairing(
    parsed.data.pairing_code,
    parsed.data.hostname,
  );
  if (!result) throw conflict("配对码不存在、已过期或已使用");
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

  // Authenticate at socket acceptance, not in a separate RPC racing token revocation.
  const response = await getHub(c.env).fetch(c.req.raw);
  if (response.status === 401) throw unauthorized("Machine Token 无效或节点已禁用");
  return response;
});
