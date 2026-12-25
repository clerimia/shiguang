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
      "curl -fsSL https://shiguang.example.com/api/machine/install.sh | bash -s -- --code 'PAIR_1234'",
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

  it("builds properly escaped SSH push commands with optional port", () => {
    const res = buildSshPushCommand({
      target: "root@1.2.3.4",
      origin: "https://shiguang.example.com",
      pairingCode: "CODE_ABC",
    });
    expect(res).toEqual({
      ok: true,
      command:
        `ssh -- 'root@1.2.3.4' "curl -fsSL https://shiguang.example.com/api/machine/install.sh | bash -s -- --code 'CODE_ABC'"`,
    });

    const withPort = buildSshPushCommand({
      target: "ops@10.0.0.8:2222",
      origin: "https://shiguang.example.com",
      pairingCode: "CODE'XYZ",
    });
    expect(withPort).toEqual({
      ok: true,
      command:
        `ssh -p 2222 -- 'ops@10.0.0.8' "curl -fsSL https://shiguang.example.com/api/machine/install.sh | bash -s -- --code 'CODE'\\\\''XYZ'"`,
    });

    expect(
      buildSshPushCommand({
        target: "root@host;id",
        origin: "https://shiguang.example.com",
        pairingCode: "CODE_ABC",
      }).ok,
    ).toBe(false);
  });
});
