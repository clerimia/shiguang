import { describe, expect, it } from "vitest";
import { extractDomain, isSafeExternalUrl } from "./url";

describe("extractDomain", () => {
  it("normalizes uppercase hostnames and strips leading www.", () => {
    expect(extractDomain("https://WWW.Example.COM/posts/1?ref=home#top")).toBe("example.com");
    expect(extractDomain("http://docs.example.com:8080/guide")).toBe("docs.example.com");
    expect(extractDomain("https://www.www.example.com")).toBe("www.example.com");
  });

  it("returns null for malformed URLs or hostless schemes", () => {
    expect(extractDomain("not-a-url")).toBeNull();
    expect(extractDomain("")).toBeNull();
    expect(extractDomain("file:///etc/passwd")).toBeNull();
    expect(extractDomain("data:text/plain;base64,SGVsbG8=")).toBeNull();
  });
});

describe("isSafeExternalUrl", () => {
  it("accepts public http/https URLs and public IP boundaries", () => {
    const allowed = [
      "https://example.com/article",
      "http://sub.example.org:8443/path?a=1",
      "http://1.1.1.1/",
      "http://172.15.255.255/",
      "http://172.32.0.1/",
      "http://100.63.255.255/",
      "http://100.128.0.1/",
      "http://[2606:2800:220:1:248:1893:25c8:1946]/",
    ];
    for (const raw of allowed) {
      expect(isSafeExternalUrl(raw), `expected allowed: ${raw}`).toBeInstanceOf(URL);
    }
  });

  it("rejects non-http(s) schemes, malformed URLs, and embedded credentials", () => {
    const blocked = [
      "",
      "not-a-url",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "https://user:pass@example.com/",
      "https://user@example.com/",
      "https://:pass@example.com/",
    ];
    for (const raw of blocked) {
      expect(isSafeExternalUrl(raw), `expected blocked: ${raw}`).toBeNull();
    }
  });

  it("blocks localhost, internal domains, private IPv4 ranges, and obfuscated IPs", () => {
    const blocked = [
      "http://localhost/",
      "http://LOCALHOST./",
      "http://api.localhost/",
      "http://printer.local/",
      "http://metadata.internal./",
      "http://router.home.arpa/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://017700000001/",
      "http://0177.0.0.1/",
      "http://0x7f.0.0.1/",
      "http://127.1/",
      "http://0.0.0.0/",
      "http://10.0.0.1/",
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.0.1/",
      "http://172.31.255.255/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://100.127.255.255/",
      "http://224.0.0.1/",
      "http://255.255.255.255/",
    ];
    for (const raw of blocked) {
      expect(isSafeExternalUrl(raw), `expected blocked: ${raw}`).toBeNull();
    }
  });

  it("blocks loopback, mapped, ULA, link-local, and multicast IPv6 addresses", () => {
    const blocked = [
      "http://[::]/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:10.0.0.1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:1.1.1.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[fe80::1]/",
      "http://[ff02::1]/",
    ];
    for (const raw of blocked) {
      expect(isSafeExternalUrl(raw), `expected blocked: ${raw}`).toBeNull();
    }
  });
});
