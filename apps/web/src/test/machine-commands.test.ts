import { describe, expect, it } from "vitest";
import {
  buildInstallCommand,
  buildSshPushCommand,
  validateSshTarget,
} from "../pages/settings/machineCommands";

describe("machineCommands", () => {
  it("validates safe SSH targets and rejects injection vectors", () => {
    expect(validateSshTarget("root@1.2.3.4")).toEqual({
      ok: true,
      value: { user: "root", host: "1.2.3.4", display: "root@1.2.3.4" },
    });
    expect(validateSshTarget("vps.example.com:2222")).toEqual({
      ok: true,
      value: { host: "vps.example.com", port: 2222, display: "vps.example.com" },
    });
    expect(validateSshTarget("ubuntu@[::1]:22")).toEqual({
      ok: true,
      value: { user: "ubuntu", host: "[::1]", port: 22, display: "ubuntu@[::1]" },
    });

    expect(validateSshTarget("").ok).toBe(false);
    expect(validateSshTarget("-oProxyCommand=id").ok).toBe(false);
    expect(validateSshTarget("root@host; rm -rf /").ok).toBe(false);
    expect(validateSshTarget("root@$(whoami)").ok).toBe(false);
    expect(validateSshTarget("root@`id`").ok).toBe(false);
    expect(validateSshTarget("root@host | sh").ok).toBe(false);
    expect(validateSshTarget("root@host && echo pwn").ok).toBe(false);
    expect(validateSshTarget("root@a..b").ok).toBe(false);
    expect(validateSshTarget("root@host:99999").ok).toBe(false);
    expect(validateSshTarget("root@host'test").ok).toBe(false);
  });

  it("builds POSIX and PowerShell install commands safely", () => {
    expect(
      buildInstallCommand({
        origin: "https://shiguang.example.com",
        os: "linux",
        pairingCode: "PAIR_1234",
      }),
    ).toBe(
      `(script=$(curl -fsSL https://shiguang.example.com/api/machine/install.sh) && printf '%s\\n' "$script" | bash -s -- --code 'PAIR_1234')`,
    );

    expect(
      buildInstallCommand({
        origin: "https://shiguang.example.com",
        os: "windows",
        pairingCode: "PAIR'1234",
      }),
    ).toBe(
      "& ([scriptblock]::Create((irm https://shiguang.example.com/api/machine/install.ps1))) -Code 'PAIR''1234'",
    );
  });

  it("limits identity and explicit replacement flags to the Linux installer", () => {
    const opts = {
      os: "linux",
      origin: "https://example.org",
      pairingCode: "PAIR",
      installShPath: "/api/machine/install-linux.sh",
    } as const;
    expect(buildInstallCommand(opts)).toMatch(/--code 'PAIR' --user dedicated\)$/);
    expect(buildInstallCommand({ ...opts, user: "current" })).toMatch(/--user current\)$/);
    const ssh = buildSshPushCommand({ ...opts, target: "admin@host", user: "root", replace: true });
    expect(ssh.ok && ssh.command).toContain("--user root --confirm-root --replace");
    expect(ssh.ok && ssh.command).not.toContain("sudo");
    expect(
      buildInstallCommand({
        ...opts,
        user: "root",
        replace: true,
        installShPath: "/api/machine/install.sh",
      }),
    ).toMatch(/--code 'PAIR' --replace\)$/);
    expect(() => buildInstallCommand({ ...opts, installShPath: "/untrusted" })).toThrow();
    expect(() => buildInstallCommand({ ...opts, origin: "http://example.org" })).toThrow(/HTTPS/);
    expect(buildInstallCommand({ ...opts, origin: "http://127.0.0.1:8787" })).toContain(
      "http://127.0.0.1:8787/api/machine/install-linux.sh",
    );
  });

  it("opts into independent modules only for a non-root Linux Go service", () => {
    const options = {
      origin: "https://example.org",
      os: "linux",
      pairingCode: "PAIR",
      installShPath: "/api/machine/install-linux.sh",
    } as const;
    expect(buildInstallCommand({ ...options, browser: true })).toMatch(
      /--user dedicated --browser\)$/,
    );
    expect(buildInstallCommand({ ...options, desktop: true })).toMatch(
      /--user dedicated --desktop\)$/,
    );
    const both = { ...options, browser: true, desktop: true };
    const ssh = buildSshPushCommand({ ...both, target: "admin@host", user: "current" });
    expect(ssh.ok && ssh.command).toContain("--user current --browser --desktop");
    expect(buildInstallCommand({ ...both, user: "root" })).toMatch(/--user root --confirm-root\)$/);
    expect(buildInstallCommand({ ...both, installShPath: undefined })).not.toMatch(
      /--browser|--desktop/,
    );
  });

  it("builds properly escaped SSH push commands with optional port", () => {
    const res = buildSshPushCommand({
      target: "root@1.2.3.4",
      origin: "https://shiguang.example.com",
      pairingCode: "CODE_ABC",
    });
    expect(res.ok && res.command).toContain(`ssh -- 'root@1.2.3.4' "(script=\\$(curl -fsSL`);
    expect(res.ok && res.command).toContain(`\\"\\$script\\" | bash -s -- --code 'CODE_ABC'`);

    const withPort = buildSshPushCommand({
      target: "ops@10.0.0.8:2222",
      origin: "https://shiguang.example.com",
      pairingCode: "CODE'XYZ",
    });
    expect(withPort.ok && withPort.command).toContain(`ssh -p 2222 -- 'ops@10.0.0.8'`);
    expect(withPort.ok && withPort.command).toContain(`--code 'CODE'\\\\''XYZ'`);

    expect(
      buildSshPushCommand({
        target: "root@host;id",
        origin: "https://shiguang.example.com",
        pairingCode: "CODE_ABC",
      }).ok,
    ).toBe(false);
  });
});
