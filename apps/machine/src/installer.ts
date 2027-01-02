import { renderInstallPs1 } from "./installer-ps1.js";
import { renderInstallSh } from "./installer-sh.js";

export interface MachineInstallerOptions {
  /** Base origin of the ShiGuang Worker (e.g. https://shiguang.example.com or http://127.0.0.1:8787). */
  origin: string;
  /** Lowercase 64-char hex SHA-256 of the UTF-8 bytes of machine-daemon.mjs. */
  sha256: string;
  /** Semantic version of the @shiguang/machine bundle. */
  version: string;
  /** Optional explicit WebSocket URL override (defaults to origin + /api/machine/ws). */
  defaultWsUrl?: string;
}

const WS_PATH = "/api/machine/ws";
const BUNDLE_PATH = "/api/machine/bundle.mjs";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
const SAFE_ORIGIN_PATTERN = /^https?:\/\/[A-Za-z0-9.:[\]-]+$/;
const IPV4_LOOPBACK_PATTERN = /^127(?:\.\d{1,3}){3}$/;

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  if (!IPV4_LOOPBACK_PATTERN.test(hostname)) return false;
  return hostname.split(".").every((part) => {
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function validateOrigin(rawOrigin: string): URL {
  const trimmed = rawOrigin.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid installer origin URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Installer origin must not include credentials, query, or hash.");
  }
  if (!SAFE_ORIGIN_PATTERN.test(parsed.origin)) {
    throw new Error("Installer origin contains unsupported characters.");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error("Installer origin must use https:// (http:// is allowed only on loopback).");
  }
  return parsed;
}

function validateWsUrl(rawWsUrl: string): string {
  const trimmed = rawWsUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid installer WebSocket URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Installer WebSocket URL must not include credentials, query, or hash.");
  }
  if (parsed.pathname !== WS_PATH) {
    throw new Error(`Installer WebSocket URL path must be ${WS_PATH}.`);
  }
  const isWss = parsed.protocol === "wss:";
  const isLoopbackWs = parsed.protocol === "ws:" && isLoopbackHost(parsed.hostname);
  if (!isWss && !isLoopbackWs) {
    throw new Error("Installer WebSocket URL must use wss:// (ws:// is allowed only on loopback).");
  }
  const href = `${parsed.protocol}//${parsed.host}${WS_PATH}`;
  if (!/^wss?:\/\/[A-Za-z0-9.:[\]-]+\/api\/machine\/ws$/.test(href)) {
    throw new Error("Installer WebSocket URL contains unsupported characters.");
  }
  return href;
}

function resolveInstallerConfig(options: MachineInstallerOptions) {
  const originUrl = validateOrigin(options.origin);
  const sha256 = options.sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(sha256)) {
    throw new Error("Installer sha256 must be a 64-character lowercase hex string.");
  }
  const version = options.version.trim();
  if (!VERSION_PATTERN.test(version)) {
    throw new Error("Installer version contains unsupported characters.");
  }
  const wsProtocol = originUrl.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = validateWsUrl(options.defaultWsUrl ?? `${wsProtocol}//${originUrl.host}${WS_PATH}`);
  const bundleUrl = `${originUrl.origin}${BUNDLE_PATH}`;
  const curlProto = originUrl.protocol === "https:" ? "=https" : "=http";
  return {
    origin: originUrl.origin,
    bundleUrl,
    wsUrl,
    sha256,
    version,
    curlProto,
  };
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Generates a self-contained, injection-safe POSIX/Bash installer for Linux (systemd)
 * and macOS (launchd). Downloads machine-daemon.mjs from the user's own Worker origin,
 * verifies its SHA-256 hash, pairs safely via stdin, and configures the background service.
 */
export function buildInstallSh(options: MachineInstallerOptions): string {
  return renderInstallSh(resolveInstallerConfig(options), shQuote);
}

/**
 * Generates a self-contained, injection-safe Windows PowerShell 5.1+ installer.
 * Downloads machine-daemon.mjs from the user's own Worker origin, verifies SHA-256 via
 * Get-FileHash, writes .env (UTF-8 no BOM) with strict ACL, pairs safely via stdin,
 * and registers/starts a per-user Scheduled Task.
 */
export function buildInstallPs1(options: MachineInstallerOptions): string {
  return renderInstallPs1(resolveInstallerConfig(options), psQuote);
}
