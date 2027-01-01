const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const BARE_NUMERIC_HOST_PATTERN = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i;

function isPrivateIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true; // 组播 / 保留 / 广播网段
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized.includes(":")) return false;
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    const v4 = IPV4_PATTERN.exec(mapped);
    if (v4) {
      const a = Number(v4[1]);
      const b = Number(v4[2]);
      return isPrivateIpv4(a, b);
    }
    return true;
  }
  const firstHextetMatch = /^([0-9a-f]{1,4}):/.exec(normalized);
  if (firstHextetMatch) {
    const first = parseInt(firstHextetMatch[1]!, 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // 组播地址
  }
  return false;
}

/** 校验外部 URL 是否安全可访问，拦截内网、回环及非标准 IP 写法以防 SSRF。 */
export function isSafeExternalUrl(rawUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;

  const hostname = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname) return null;

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa")
  ) {
    return null;
  }

  if (BARE_NUMERIC_HOST_PATTERN.test(hostname)) return null;

  const v4 = IPV4_PATTERN.exec(hostname);
  if (v4) {
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
    if (isPrivateIpv4(octets[0]!, octets[1]!)) return null;
  }

  // 拦截八进制/十六进制或省略段数的 IPv4 变形写法，如 0177.0.0.1 或 0x7f.0.0.1。
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){1,3}$/i.test(hostname)) {
    const parts = hostname.split(".");
    if (
      parts.length !== 4 ||
      parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith("0")))
    ) {
      return null;
    }
  }

  if (hostname.startsWith("[") || hostname.includes(":")) {
    if (isBlockedIpv6(hostname)) return null;
  }

  return url;
}

/** 提取小写且去除前导 www. 的域名，解析失败或无主机名时返回 null。 */
export function extractDomain(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}
