import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MACHINE_DEFAULT_EXEC_TIMEOUT_MS,
  MACHINE_DEFAULT_MAX_OUTPUT_BYTES,
  MACHINE_MAX_ARTIFACT_BYTES,
  MACHINE_MAX_EXEC_TIMEOUT_MS,
  MACHINE_MAX_READ_BYTES,
} from "./protocol.js";

export interface MachineConfig {
  machineId: string;
  machineName: string;
  wsUrl: string;
  token: string;
  workspace: string;
  healthHost: string;
  healthPort: number;
  heartbeatIntervalMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  execDefaultTimeoutMs: number;
  execMaxTimeoutMs: number;
  maxOutputBytes: number;
  maxReadBytes: number;
  maxArtifactBytes: number;
  allowedEnvKeys: string[];
}

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

export function loadDotEnvInto(filePath: string, target: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseDotEnv(raw);
    for (const [key, value] of Object.entries(parsed)) {
      if (target[key] === undefined) {
        target[key] = value;
      }
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MachineConfig {
  const defaultWorkspace =
    process.platform === "win32"
      ? path.join(os.tmpdir(), "shiguang-machine-workspace")
      : "/opt/shiguang-machine/workspace";

  const execMaxTimeoutMs = parsePositiveInt(
    env.MACHINE_EXEC_MAX_TIMEOUT_MS,
    MACHINE_MAX_EXEC_TIMEOUT_MS,
    1_000,
  );
  const execDefaultTimeoutMs = Math.min(
    parsePositiveInt(env.MACHINE_EXEC_TIMEOUT_MS, MACHINE_DEFAULT_EXEC_TIMEOUT_MS, 1_000),
    execMaxTimeoutMs,
  );

  const healthHost = (env.MACHINE_HEALTH_HOST ?? "127.0.0.1").trim();
  // Defense-in-depth: never accidentally expose local health endpoint on all interfaces.
  const safeHealthHost =
    healthHost === "127.0.0.1" || healthHost === "::1" || healthHost === "localhost"
      ? healthHost
      : "127.0.0.1";

  return {
    machineId: (env.MACHINE_ID ?? os.hostname()).trim() || "vps-default",
    machineName: (env.MACHINE_NAME ?? os.hostname()).trim() || "Personal VPS",
    wsUrl: (env.MACHINE_WS_URL ?? "").trim(),
    token: (env.MACHINE_TOKEN ?? "").trim(),
    workspace: path.resolve((env.MACHINE_WORKSPACE ?? defaultWorkspace).trim() || defaultWorkspace),
    healthHost: safeHealthHost,
    healthPort: parsePositiveInt(env.MACHINE_HEALTH_PORT, 18790, 1),
    heartbeatIntervalMs: parsePositiveInt(env.MACHINE_HEARTBEAT_MS, 30_000, 1_000),
    reconnectBaseMs: parsePositiveInt(env.MACHINE_RECONNECT_BASE_MS, 1_000, 100),
    reconnectMaxMs: parsePositiveInt(env.MACHINE_RECONNECT_MAX_MS, 60_000, 1_000),
    execDefaultTimeoutMs,
    execMaxTimeoutMs,
    maxOutputBytes: parsePositiveInt(
      env.MACHINE_MAX_OUTPUT_BYTES,
      MACHINE_DEFAULT_MAX_OUTPUT_BYTES,
      1_024,
    ),
    maxReadBytes: parsePositiveInt(env.MACHINE_MAX_READ_BYTES, MACHINE_MAX_READ_BYTES, 1_024),
    maxArtifactBytes: parsePositiveInt(
      env.MACHINE_MAX_ARTIFACT_BYTES,
      MACHINE_MAX_ARTIFACT_BYTES,
      1_024,
    ),
    allowedEnvKeys: parseCsvList(env.MACHINE_ALLOWED_ENV_KEYS),
  };
}
