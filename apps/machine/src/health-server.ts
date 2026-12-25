import http from "node:http";
import os from "node:os";
import type { MachineConfig } from "./config.js";
import { getDiskFreeMb } from "./system-info.js";
import type { WsClientStatus } from "./ws-client.js";

export interface HealthServerHandle {
  port: number;
  host: string;
  close: () => Promise<void>;
}

export async function startHealthServer(
  config: MachineConfig,
  startedAtMs: number,
  getWsStatus: () => WsClientStatus,
): Promise<HealthServerHandle> {
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && (urlPath === "/health" || urlPath === "/")) {
      const diskFreeMb = await getDiskFreeMb(config.workspace);
      const body = {
        ok: true,
        service: "shiguang-machine",
        machineId: config.machineId,
        machineName: config.machineName,
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        workspace: config.workspace,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        diskFreeMb,
        ws: getWsStatus(),
        ts: new Date().toISOString(),
      };
      const payload = JSON.stringify(body);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
        "Cache-Control": "no-store",
      });
      res.end(payload);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "NOT_FOUND" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.healthPort, config.healthHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : config.healthPort;

  return {
    host: config.healthHost,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
