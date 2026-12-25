export type DeviceOs = "linux" | "macos" | "windows";

const SSH_TARGET_RE =
  /^(?:([A-Za-z0-9_][A-Za-z0-9._-]{0,63})@)?(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9.-]{0,252})(?::(\d{1,5}))?$/;

const DANGEROUS_ORIGIN_RE = /['"`$\\;\s|&<>()\r\n]/;

export interface ParsedSshTarget {
  user?: string;
  host: string;
  port?: number;
  display: string;
}

export function validateSshTarget(
  raw: string,
): { ok: true; value: ParsedSshTarget } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "请输入 SSH 目标" };
  if (trimmed.startsWith("-")) return { ok: false, error: "SSH 目标不能以 - 开头" };
  const match = SSH_TARGET_RE.exec(trimmed);
  if (!match) return { ok: false, error: "格式应为 user@host 或 host" };

  const user = match[1];
  const host = match[2] ?? "";
  const portText = match[3];
  if (host.includes("..")) return { ok: false, error: "主机名格式无效" };

  let port: number | undefined;
  if (portText !== undefined) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: "端口须在 1–65535 之间" };
    }
  }

  return {
    ok: true,
    value: {
      ...(user ? { user } : {}),
      host,
      ...(port !== undefined ? { port } : {}),
      display: user ? `${user}@${host}` : host,
    },
  };
}

function escapePosixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function escapePowerShellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function normalizeInstallUrl(origin: string, path: string): string {
  const safePath = path.startsWith("/") ? path : `/${path}`;
  const full = `${origin.replace(/\/+$/, "")}${safePath}`;
  if (DANGEROUS_ORIGIN_RE.test(full)) {
    throw new Error("当前站点地址包含不支持的字符");
  }
  return full;
}

export function buildInstallCommand({
  origin,
  os,
  pairingCode,
  installShPath = "/api/machine/install.sh",
  installPs1Path = "/api/machine/install.ps1",
}: {
  origin: string;
  os: DeviceOs;
  pairingCode: string;
  installShPath?: string;
  installPs1Path?: string;
}): string {
  if (os === "windows") {
    const url = normalizeInstallUrl(origin, installPs1Path);
    return `& ([scriptblock]::Create((irm ${url}))) -Code ${escapePowerShellSingleQuote(pairingCode)}`;
  }
  const url = normalizeInstallUrl(origin, installShPath);
  return `curl -fsSL ${url} | bash -s -- --code ${escapePosixSingleQuote(pairingCode)}`;
}

export function buildSshPushCommand({
  target,
  origin,
  pairingCode,
  installShPath = "/api/machine/install.sh",
}: {
  target: string;
  origin: string;
  pairingCode: string;
  installShPath?: string;
}): { ok: true; command: string } | { ok: false; error: string } {
  const parsed = validateSshTarget(target);
  if (!parsed.ok) return parsed;
  const url = normalizeInstallUrl(origin, installShPath);
  const remoteScript = `curl -fsSL ${url} | bash -s -- --code ${escapePosixSingleQuote(pairingCode)}`;
  const portFlag = parsed.value.port !== undefined ? `-p ${parsed.value.port} ` : "";
  const escapedRemote = remoteScript.replace(/([\\"`$])/g, "\\$1");
  return {
    ok: true,
    command: `ssh ${portFlag}-- ${escapePosixSingleQuote(parsed.value.display)} "${escapedRemote}"`,
  };
}
