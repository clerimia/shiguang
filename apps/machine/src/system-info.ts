import fs from "node:fs/promises";
import os from "node:os";
import type { MachineConfig } from "./config.js";
import {
  ALL_MACHINE_CAPABILITIES,
  MACHINE_PROTOCOL_VERSION,
  type MachineHeartbeat,
  type MachineHello,
} from "./protocol.js";

export async function getDiskFreeMb(dirPath: string): Promise<number | null> {
  try {
    const stat = await fs.statfs(dirPath);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(freeBytes)) return null;
    return Math.floor(freeBytes / (1024 * 1024));
  } catch {
    return null;
  }
}

export function collectHello(config: MachineConfig): MachineHello {
  return {
    type: "hello",
    protocolVersion: MACHINE_PROTOCOL_VERSION,
    nodeId: config.machineId,
    hostname: os.hostname(),
    platform: process.platform,
    nodeVersion: process.version,
    workspace: config.workspace,
    capabilities: [...ALL_MACHINE_CAPABILITIES],
  };
}

export async function collectHeartbeat(
  config: MachineConfig,
  startedAtMs: number,
): Promise<MachineHeartbeat> {
  const diskFreeMb = await getDiskFreeMb(config.workspace);
  return {
    type: "heartbeat",
    timestamp: Date.now(),
    hostname: os.hostname(),
    platform: process.platform,
    nodeVersion: process.version,
    workspace: config.workspace,
    uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
    diskFreeMb,
  };
}
