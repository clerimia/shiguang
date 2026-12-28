export type DeviceOs = "linux" | "macos" | "windows";
export type InstallUser = "dedicated" | "current" | "root";
export const linuxInstaller = "/api/machine/install-linux.sh";

interface InstallOptions {
  origin: string;
  pairingCode: string;
  installShPath?: string;
  user?: InstallUser;
  browser?: boolean;
  desktop?: boolean;
  replace?: boolean;
}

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
  const site = new URL(origin);
  const loopback = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(site.hostname);
  if (site.protocol !== "https:" && !(loopback && site.protocol === "http:")) {
    throw new Error("请通过 HTTPS 获取安装命令");
  }
  const full = `${site.origin}${path}`;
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
  user = "dedicated",
  browser = false,
  desktop = false,
  replace = false,
}: InstallOptions & { os: DeviceOs; installPs1Path?: string }): string {
  if (os === "windows") {
    if (installPs1Path !== "/api/machine/install.ps1") throw new Error("不支持的安装脚本");
    const url = normalizeInstallUrl(origin, installPs1Path);
    return `& ([scriptblock]::Create((irm ${url}))) -Code ${escapePowerShellSingleQuote(pairingCode)}`;
  }
  if (installShPath !== linuxInstaller && installShPath !== "/api/machine/install.sh") {
    throw new Error("不支持的安装脚本");
  }
  const url = normalizeInstallUrl(origin, installShPath);
  let args = `--code ${escapePosixSingleQuote(pairingCode)}`;
  if (installShPath === linuxInstaller) {
    args += ` --user ${user}`;
    if (user === "root") args += " --confirm-root";
    else if (os === "linux") {
      if (browser) args += " --browser";
      if (desktop) args += " --desktop";
    }
  }
  if (replace && os === "linux") args += " --replace";
  // Only feed Bash a complete download. Keep the script variable local to this command.
  return `(script=$(curl -fsSL ${url}) && printf '%s\\n' "$script" | bash -s -- ${args})`;
}

export function buildSshPushCommand({
  target,
  ...options
}: InstallOptions & { target: string }):
  { ok: true; command: string } | { ok: false; error: string } {
  const parsed = validateSshTarget(target);
  if (!parsed.ok) return parsed;
  const remoteScript = buildInstallCommand({ ...options, os: "linux" });
  const portFlag = parsed.value.port !== undefined ? `-p ${parsed.value.port} ` : "";
  const escapedRemote = remoteScript.replace(/([\\"`$])/g, "\\$1");
  return {
    ok: true,
    command: `ssh ${portFlag}-- ${escapePosixSingleQuote(parsed.value.display)} "${escapedRemote}"`,
  };
}

export interface InstallTicketPlatformInput {
  isExistingNode: boolean;
  platform?: string | null;
  installShPath: string;
  installPs1Path?: string;
}

export interface ResolvedInstallPlatform {
  existing: boolean;
  windows: boolean;
  linux: boolean;
  os: DeviceOs;
  installShPath: string;
  installPs1Path?: string;
  isGoInstaller: boolean;
}

export function resolveInstallPlatform(
  input: InstallTicketPlatformInput,
): ResolvedInstallPlatform {
  // The deployment's current installer can differ from an existing client's platform.
  const platform = input.isExistingNode ? input.platform?.toLowerCase() : "linux";
  const windows = Boolean(platform?.startsWith("win"));
  const linux = !platform || platform.startsWith("linux");
  const installShPath = linux ? input.installShPath : "/api/machine/install.sh";
  return {
    existing: input.isExistingNode,
    windows,
    linux,
    os: windows ? "windows" : linux ? "linux" : "macos",
    installShPath,
    installPs1Path: input.isExistingNode ? input.installPs1Path : undefined,
    isGoInstaller: installShPath === linuxInstaller,
  };
}

export function resolveTicketCommand({
  platform,
  origin,
  pairingCode,
  mode,
  target,
  user,
  browser,
  desktop,
}: {
  platform: ResolvedInstallPlatform;
  origin: string;
  pairingCode: string;
  mode: "local" | "ssh";
  target: string;
  user: InstallUser;
  browser: boolean;
  desktop: boolean;
}): { command: string; error: string } {
  const options = {
    origin,
    pairingCode,
    installShPath: platform.installShPath,
    user,
    browser,
    desktop,
    replace: platform.existing && platform.linux,
  };
  try {
    if (mode === "ssh") {
      const result = buildSshPushCommand({ ...options, target });
      if (result.ok) return { command: result.command, error: "" };
      return { command: "", error: target.trim() ? result.error : "" };
    }
    return {
      command: buildInstallCommand({
        ...options,
        os: platform.os,
        installPs1Path: platform.installPs1Path,
      }),
      error: "",
    };
  } catch (cause) {
    return {
      command: "",
      error: cause instanceof Error ? cause.message : "无法生成安装命令",
    };
  }
}
