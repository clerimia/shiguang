import { execSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const E2E_PASSCODE = "e2e-synthetic-passcode-2026";
export const E2E_SESSION_SECRET = "e2e-synthetic-session-secret-0123456789abcdef";

const ROOT_DIR = process.cwd();

export interface IsolatedAppServer {
  baseUrl: string;
  passcode: string;
  persistDir: string;
  stop: () => Promise<void>;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function killProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /pid ${pid} /t /f`, { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Ignore already-exited processes.
    }
  }
}

export async function startIsolatedAppServer(): Promise<IsolatedAppServer> {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "shiguang-e2e-"));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Blank any developer .dev.vars external credentials and force deterministic mock LLM + real auth.
  const wranglerPkg = require.resolve("wrangler/package.json", {
    paths: [path.join(ROOT_DIR, "apps", "api")],
  });
  const wranglerBin = path.join(path.dirname(wranglerPkg), "bin", "wrangler.js");
  const args = [
    wranglerBin,
    "dev",
    "--config",
    path.join(ROOT_DIR, "apps", "api", "wrangler.jsonc"),
    "--port",
    String(port),
    "--inspector-port",
    "0",
    "--persist-to",
    persistDir,
    "--show-interactive-dev-session=false",
    "--var",
    "AUTH_MODE:passcode",
    "--var",
    "APP_ENV:development",
    "--var",
    `APP_PASSCODE:${E2E_PASSCODE}`,
    "--var",
    `SESSION_SECRET:${E2E_SESSION_SECRET}`,
    "--var",
    "LLM_PROVIDER:mock",
    "--var",
    "BOT_NAME:拾光",
    "--var",
    "TIMEZONE:Asia/Shanghai",
    "--var",
    "ANTHROPIC_API_KEY:",
    "--var",
    "LLM_API_KEY:",
    "--var",
    "LLM_MODEL:",
    "--var",
    "LLM_BASE_URL:",
    "--var",
    "TAVILY_API_KEY:",
    "--var",
    "FEISHU_APP_ID:",
    "--var",
    "FEISHU_APP_SECRET:",
    "--var",
    "MACHINE_TOKEN:",
  ];

  const proc = spawn(process.execPath, args, {
    cwd: path.join(ROOT_DIR, "apps", "api"),
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: "false",
      CI: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let logs = "";
  proc.stdout?.on("data", (chunk) => {
    logs += String(chunk);
    if (logs.length > 16_000) logs = logs.slice(-16_000);
  });
  proc.stderr?.on("data", (chunk) => {
    logs += String(chunk);
    if (logs.length > 16_000) logs = logs.slice(-16_000);
  });

  const deadline = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      fs.rmSync(persistDir, { recursive: true, force: true });
      throw new Error(`wrangler dev exited early (${proc.exitCode}):\n${logs}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/auth/config`);
      const text = await response.text();
      if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
        const parsed = JSON.parse(text) as { auth_mode?: string; configured?: boolean };
        if (parsed.auth_mode === "passcode" && parsed.configured) {
          ready = true;
          break;
        }
      }
    } catch {
      // Server not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }

  if (!ready) {
    killProcessTree(proc);
    fs.rmSync(persistDir, { recursive: true, force: true });
    throw new Error(`Timed out waiting for isolated wrangler dev on ${baseUrl}:\n${logs}`);
  }

  return {
    baseUrl,
    passcode: E2E_PASSCODE,
    persistDir,
    stop: async () => {
      killProcessTree(proc);
      await new Promise((resolve) => setTimeout(resolve, 250));
      fs.rmSync(persistDir, { recursive: true, force: true });
    },
  };
}
