import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { isIPv4 } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { loadConfig, type MachineConfig } from "./config.js";
import { isInsideRoot } from "./jail.js";

const WS_PATH = "/api/machine/ws";
const DEFAULT_FILE = ".env.machine-credentials.json";

// Only fixed, local diagnostics may cross the CLI logging boundary.
export class PairingError extends Error {}

function machineUrl(value: string): URL {
  const url = URL.parse(value);
  const host = url?.hostname ?? "";
  const loopback =
    host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
  if (
    !url ||
    !/^wss?:\/\/[^/?#@\\\s]+\/api\/machine\/ws$/i.test(value) ||
    url.pathname !== WS_PATH ||
    (url.protocol !== "wss:" && !(url.protocol === "ws:" && loopback))
  ) {
    throw new PairingError(
      "Set MACHINE_WS_URL to wss://host/api/machine/ws (ws only on loopback).",
    );
  }
  return url;
}

type Input = Readable & { isTTY?: boolean };

async function readCode(input: Input): Promise<string> {
  // In terminal mode readline disables echo. With no output stream it never redraws the line.
  const lines = createInterface({ input, terminal: !!input.isTTY, historySize: 0 });
  lines.on("SIGINT", () => lines.close());
  if (input.isTTY) process.stderr.write("Pairing code (hidden) > ");
  try {
    for await (const line of lines) return line;
    return "";
  } finally {
    lines.close();
    if (input.isTTY) process.stderr.write("\n");
  }
}

function credentials(value: unknown) {
  const { node_id, token } = value as Record<string, unknown>;
  if (
    typeof node_id !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,128}$/.test(node_id) ||
    typeof token !== "string" ||
    !/^[\x21-\x7e]{16,1024}$/.test(token)
  ) {
    throw new PairingError("Invalid Machine credentials.");
  }
  return { node_id, token };
}

async function exchange(ws: URL, code: string) {
  const url = new URL("/api/machine/pair", ws);
  url.protocol = ws.protocol === "wss:" ? "https:" : "http:";
  try {
    const response = await fetch(url.href, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairing_code: code, hostname: hostname() }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || response.redirected) throw new Error();
    const data = (await response.json()) as Record<string, unknown>;
    if (data.ws_path !== WS_PATH) throw new Error();
    return { ...credentials(data), ws_url: ws.href };
  } catch {
    throw new PairingError("Pairing failed. Check the server and request a fresh code.");
  }
}

// The workspace or credentials directory may not exist on the first run.
async function resolveAncestors(file: string): Promise<string> {
  try {
    return await fs.realpath(file);
  } catch (err) {
    const parent = path.dirname(file);
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === file) throw err;
    return path.join(await resolveAncestors(parent), path.basename(file));
  }
}

async function credentialsPath(env: NodeJS.ProcessEnv, workspace: string): Promise<string> {
  const file = path.resolve(env.MACHINE_CREDENTIALS_FILE?.trim() || DEFAULT_FILE);
  const dir = await resolveAncestors(path.dirname(file));
  const resolved = path.join(dir, path.basename(file));
  if (isInsideRoot(workspace, file) || isInsideRoot(await resolveAncestors(workspace), resolved)) {
    throw new PairingError("MACHINE_CREDENTIALS_FILE must be outside MACHINE_WORKSPACE.");
  }
  const envFile = await resolveAncestors(path.resolve(env.MACHINE_ENV_FILE ?? ".env"));
  if (path.basename(file).toLowerCase() === ".env" || !path.relative(envFile, resolved)) {
    throw new PairingError("Use a separate file for Machine credentials.");
  }
  return resolved;
}

// Node's mode bits do not restrict Windows readers. Protect the empty file before writing,
// and check the owner and access rules again when loading. No code or token goes to PowerShell.
async function windowsPermissions(file: string, protect: boolean): Promise<void> {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if ($env:PROTECT -eq '1') {
      $acl = [IO.File]::GetAccessControl($env:FILE_PATH)
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($rule in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) {
        [void]$acl.RemoveAccessRuleSpecific($rule)
      }
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
      [IO.File]::SetAccessControl($env:FILE_PATH, $acl)
    }
    $acl = [IO.File]::GetAccessControl($env:FILE_PATH)
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $sid) { exit 1 }
    }
  `;
  await promisify(execFile)(
    path.join(root, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, env: { SystemRoot: root, FILE_PATH: file, PROTECT: protect ? "1" : "0" } },
  );
}

async function readStored(file: string) {
  const stat = await fs.lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) {
    throw new PairingError("Expected a private Machine credentials file.");
  }
  if (process.platform === "win32") {
    await windowsPermissions(file, false);
  } else if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new PairingError("Machine credentials must be owned by the current user with mode 0600.");
  }
  const data = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
  if (typeof data.ws_url !== "string") throw new PairingError("Invalid Machine credentials file.");
  return { ...credentials(data), ws_url: machineUrl(data.ws_url).href };
}

export async function pairMachine(
  env: NodeJS.ProcessEnv,
  { replace = false, input = process.stdin }: { replace?: boolean; input?: Input } = {},
): Promise<void> {
  const config = loadConfig(env);
  const url = machineUrl(config.wsUrl);
  if (config.token) throw new PairingError("Remove MACHINE_TOKEN before pairing this device.");
  try {
    const file = await credentialsPath(env, config.workspace);
    const existing = await readStored(file);
    if (existing && !replace) {
      throw new PairingError("Credentials already exist. Use pair --replace to replace them.");
    }
    const code = (env.MACHINE_PAIRING_CODE ?? (await readCode(input))).trim();
    if (!/^[\x21-\x7e]{24,128}$/.test(code)) throw new PairingError("Invalid pairing code.");

    // Check local access before spending a one-use code. Publish a complete sibling file only.
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    const handle = await fs.open(temp, "wx", 0o600);
    try {
      try {
        if (process.platform === "win32") await windowsPermissions(temp, true);
        const record = await exchange(url, code);
        await handle.writeFile(`${JSON.stringify(record)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // link is atomic and, unlike rename, cannot clobber a concurrently created target.
      if (existing) await fs.rename(temp, file);
      else await fs.link(temp, file);
    } finally {
      await fs.unlink(temp).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
    }
  } catch (err) {
    if (err instanceof PairingError) throw err;
    throw new PairingError(
      "Cannot access or save Machine credentials. Check the file and permissions.",
    );
  }
}

export async function loadMachineConfig(env: NodeJS.ProcessEnv): Promise<MachineConfig> {
  const config = loadConfig(env);
  if (!config.wsUrl) return config; // Preserve standby mode.
  const url = machineUrl(config.wsUrl);
  if (config.token) return config;
  try {
    const stored = await readStored(await credentialsPath(env, config.workspace));
    if (!stored) return config;
    if (
      stored.ws_url !== url.href ||
      (env.MACHINE_ID?.trim() && config.machineId !== stored.node_id)
    ) {
      throw new PairingError("MACHINE_WS_URL or MACHINE_ID conflicts with the paired device.");
    }
    return { ...config, machineId: stored.node_id, token: stored.token };
  } catch (err) {
    if (err instanceof PairingError) throw err;
    throw new PairingError("Cannot read Machine credentials. Check the file and permissions.");
  }
}
