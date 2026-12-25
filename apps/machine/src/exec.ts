import { spawn } from "node:child_process";
import type { MachineExecParams, MachineExecResult } from "./protocol.js";
import { JailError, type WorkspaceJail } from "./jail.js";

const BASE_ALLOWED_ENV_KEYS =
  process.platform === "win32"
    ? [
        "PATH",
        "Path",
        "LANG",
        "LC_ALL",
        "TERM",
        "TZ",
        "TEMP",
        "TMP",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
      ]
    : ["PATH", "LANG", "LC_ALL", "TERM", "TZ", "TMPDIR", "TEMP", "TMP"];

const SENSITIVE_ENV_KEY_PATTERN =
  /(KEY|TOKEN|SECRET|PASSWORD|PASSCODE|CREDENTIAL|AUTH|COOKIE|PRIVATE|DATABASE_URL|API_)/i;

export interface ExecRunnerOptions {
  jail: WorkspaceJail;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
  allowedEnvKeys?: string[];
}

export function buildScrubbedEnv(
  sourceEnv: NodeJS.ProcessEnv,
  allowedExtraKeys: string[] = [],
  requestedEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  const allowSet = new Set<string>([...BASE_ALLOWED_ENV_KEYS, ...allowedExtraKeys]);

  for (const key of allowSet) {
    const val = sourceEnv[key];
    if (val !== undefined) {
      scrubbed[key] = val;
    }
  }

  // Always force a safe non-interactive default if unset on Linux.
  if (!scrubbed.PATH && process.platform !== "win32") {
    scrubbed.PATH = "/usr/local/bin:/usr/bin:/bin";
  }

  if (requestedEnv) {
    for (const [key, value] of Object.entries(requestedEnv)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (SENSITIVE_ENV_KEY_PATTERN.test(key) && !allowSet.has(key)) continue;
      scrubbed[key] = String(value);
    }
  }

  return scrubbed;
}

interface CappedBuffer {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

function appendCapped(target: CappedBuffer, chunk: Buffer, maxBytes: number): void {
  if (target.bytes >= maxBytes) {
    target.truncated = true;
    return;
  }
  const remaining = maxBytes - target.bytes;
  if (chunk.byteLength > remaining) {
    target.chunks.push(chunk.subarray(0, remaining));
    target.bytes += remaining;
    target.truncated = true;
  } else {
    target.chunks.push(chunk);
    target.bytes += chunk.byteLength;
  }
}

export async function runControlledExec(
  params: MachineExecParams,
  options: ExecRunnerOptions,
): Promise<MachineExecResult> {
  const command = typeof params.command === "string" ? params.command.trim() : "";
  if (!command) {
    throw new JailError("BAD_REQUEST", "Command must be a non-empty string");
  }

  const cwd = await options.jail.resolveCwd(params.cwd);

  const requestedTimeout =
    typeof params.timeoutMs === "number" &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? Math.floor(params.timeoutMs)
      : options.defaultTimeoutMs;
  const timeoutMs = Math.min(Math.max(requestedTimeout, 100), options.maxTimeoutMs);

  const requestedMaxOutput =
    typeof params.maxOutputBytes === "number" &&
    Number.isFinite(params.maxOutputBytes) &&
    params.maxOutputBytes >= 1024
      ? Math.floor(params.maxOutputBytes)
      : options.maxOutputBytes;
  const maxOutputBytes = Math.min(requestedMaxOutput, 262_144);

  const env = buildScrubbedEnv(process.env, options.allowedEnvKeys ?? [], params.env);
  env.HOME = cwd;

  const stdoutBuf: CappedBuffer = { chunks: [], bytes: 0, truncated: false };
  const stderrBuf: CappedBuffer = { chunks: [], bytes: 0, truncated: false };

  const startedAt = Date.now();
  let timedOut = false;

  const isWin = process.platform === "win32";
  const shell = isWin ? process.env.COMSPEC || "cmd.exe" : "/bin/sh";
  const shellArgs = isWin ? ["/d", "/c", command] : ["-c", command];

  return new Promise<MachineExecResult>((resolve, reject) => {
    const child = spawn(shell, shellArgs, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: isWin,
      detached: !isWin,
    });

    const killTree = (sig: NodeJS.Signals): void => {
      if (child.exitCode !== null || child.pid === undefined) return;
      try {
        if (!isWin) {
          process.kill(-child.pid, sig);
        } else {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.unref();
        }
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Process already exited.
        }
      }
    };

    let forceKillTimer: NodeJS.Timeout | undefined;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      forceKillTimer = setTimeout(() => {
        killTree("SIGKILL");
      }, 1_500);
      forceKillTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      appendCapped(stdoutBuf, chunk, maxOutputBytes);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      appendCapped(stderrBuf, chunk, maxOutputBytes);
    });

    child.on("error", (err) => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      reject(new JailError("EXEC_FAILED", err.message));
    });

    child.on("close", (code, signal) => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      const durationMs = Date.now() - startedAt;
      resolve({
        exitCode: code,
        signal: signal ?? null,
        stdout: Buffer.concat(stdoutBuf.chunks).toString("utf8"),
        stderr: Buffer.concat(stderrBuf.chunks).toString("utf8"),
        durationMs,
        timedOut,
        truncated: stdoutBuf.truncated || stderrBuf.truncated,
      });
    });
  });
}
