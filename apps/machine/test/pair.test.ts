import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PairingError, loadMachineConfig, pairMachine } from "../src/pair.js";

const PAIRING_CODE = "pairing-code-for-test-1234567890";
const WS_URL = "ws://127.0.0.1:8787/api/machine/ws";

function input(code = PAIRING_CODE): Readable {
  return Readable.from([`${code}\n`]);
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function writePrivateCredentials(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, { mode: 0o600 });
  if (process.platform === "win32") {
    const root = process.env.SystemRoot ?? "C:\\Windows";
    const script = `
      $ErrorActionPreference = 'Stop'
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl = [IO.File]::GetAccessControl($env:FILE_PATH)
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($rule in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) {
        [void]$acl.RemoveAccessRuleSpecific($rule)
      }
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
      [IO.File]::SetAccessControl($env:FILE_PATH, $acl)
    `;
    await promisify(execFile)(
      path.join(root, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, env: { SystemRoot: root, FILE_PATH: file } },
    );
  }
}

describe("Machine pairing", () => {
  let root: string;
  let workspace: string;
  let credentialsFile: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-pair-test-"));
    workspace = path.join(root, "workspace");
    credentialsFile = path.join(root, "state", "machine-credentials.json");
    fetchMock = vi.fn().mockResolvedValue(
      response({
        node_id: "node-test",
        token: "sgm_token_for_test_123456",
        ws_path: "/api/machine/ws",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(root, { recursive: true, force: true });
  });

  function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      MACHINE_WS_URL: WS_URL,
      MACHINE_WORKSPACE: workspace,
      MACHINE_CREDENTIALS_FILE: credentialsFile,
      ...overrides,
    };
  }

  it("exchanges a stdin pairing code and atomically stores credentials", async () => {
    await pairMachine(env(), { input: input() });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8787/api/machine/pair");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ pairing_code: PAIRING_CODE, hostname: os.hostname() }),
    });
    const saved = JSON.parse(await fs.readFile(credentialsFile, "utf8")) as Record<string, string>;
    expect(saved).toEqual({
      node_id: "node-test",
      token: "sgm_token_for_test_123456",
      ws_url: WS_URL,
    });
    if (process.platform !== "win32") {
      expect((await fs.stat(credentialsFile)).mode & 0o077).toBe(0);
    }
  });

  it("loads stored credentials without a network request", async () => {
    await writePrivateCredentials(
      credentialsFile,
      JSON.stringify({ node_id: "node-saved", token: "sgm_saved_token_123456", ws_url: WS_URL }),
    );

    const config = await loadMachineConfig(env());

    expect(config.machineId).toBe("node-saved");
    expect(config.token).toBe("sgm_saved_token_123456");
    expect(config.wsUrl).toBe(WS_URL);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires an explicit replace flag for an existing credential file", async () => {
    const original = JSON.stringify({
      node_id: "old",
      token: "sgm_old_token_123456",
      ws_url: WS_URL,
    });
    await writePrivateCredentials(credentialsFile, original);

    await expect(pairMachine(env(), { input: input() })).rejects.toThrow(
      "Credentials already exist. Use pair --replace to replace them.",
    );
    expect(await fs.readFile(credentialsFile, "utf8")).toBe(original);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("replaces credentials only with the explicit flag", async () => {
    await writePrivateCredentials(
      credentialsFile,
      JSON.stringify({ node_id: "old", token: "sgm_old_token_123456", ws_url: WS_URL }),
    );

    await pairMachine(env(), { input: input(), replace: true });

    expect(JSON.parse(await fs.readFile(credentialsFile, "utf8"))).toMatchObject({
      node_id: "node-test",
      token: "sgm_token_for_test_123456",
    });
  });

  it("does not leave a credential file after a failed exchange", async () => {
    fetchMock.mockResolvedValueOnce(response({ error: "invalid" }, 400));

    await expect(pairMachine(env(), { input: input() })).rejects.toBeInstanceOf(PairingError);
    await expect(fs.access(credentialsFile)).rejects.toThrow();
    const files = await fs.readdir(path.dirname(credentialsFile)).catch(() => []);
    expect(files.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects public insecure WebSocket URLs before consuming the code", async () => {
    await expect(
      pairMachine(env({ MACHINE_WS_URL: "ws://example.test/api/machine/ws" }), { input: input() }),
    ).rejects.toThrow("wss://host/api/machine/ws");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects redirects and does not expose response details", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("secret response body", {
        status: 302,
        headers: { Location: "https://example.test/" },
      }),
    );

    const error = await pairMachine(env(), { input: input() }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PairingError);
    expect((error as Error).message).toBe(
      "Pairing failed. Check the server and request a fresh code.",
    );
    expect((error as Error).message).not.toContain("secret response body");
  });
});
