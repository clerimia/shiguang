import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import ts from "typescript";
import { buildInstallPs1, buildInstallSh } from "../src/installer.js";

const execFileAsync = promisify(execFile);
// System32/bash.exe is a WSL launcher. Prefer the shell shipped with Git on Windows.
const bash =
  (process.platform === "win32" &&
    [
      process.env.ProgramFiles,
      process.env.ProgramW6432,
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"),
    ]
      .map((root) => root && path.join(root, "Git", "bin", "bash.exe"))
      .find((exe) => exe && existsSync(exe))) ||
  "bash";

function runBash(script: string, syntaxOnly = false) {
  const result = execFileAsync(bash, [syntaxOnly ? "-n" : "-s"], {
    windowsHide: true,
    // Let MSYS represent dangling links even without Windows symlink privileges.
    env: process.platform === "win32" ? { ...process.env, MSYS: "winsymlinks:sys" } : process.env,
  });
  result.child.stdin!.end(script + "\n");
  return result;
}

const testDir = path.dirname(fileURLToPath(import.meta.url));
const machineRoot = path.resolve(testDir, "..");
let bundleDir: string;
let bundlePath: string;
let bundleShaPath: string;
let generatedPath: string;

beforeAll(async () => {
  bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-test-build-"));
  bundlePath = path.join(bundleDir, "machine-daemon.mjs");
  bundleShaPath = `${bundlePath}.sha256`;
  generatedPath = path.join(bundleDir, "machine-bundle.ts");
  await execFileAsync(process.execPath, ["scripts/build-bundle.mjs", "--test-outdir", bundleDir], {
    cwd: machineRoot,
  });
});

afterAll(async () => {
  if (bundleDir) await fs.rm(bundleDir, { recursive: true, force: true });
});

const SAMPLE_CODE = "pairing-code-bundle-test-1234567890";
const SAMPLE_TOKEN = "sgm_bundle_test_token_1234567890";

async function runNodeWithStdin(
  args: string[],
  { cwd, env, stdin = "" }: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
    if (stdin) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

describe("Single-file machine bundle", () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-bundle-test-"));
    tempDirs.push(dir);
    return dir;
  }

  async function startMockServer(options: {
    bundleContent?: string;
    pairStatus?: number;
    pairBody?: unknown;
  }) {
    const receivedCodes: string[] = [];
    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/machine/bundle.mjs") {
        const body = options.bundleContent ?? (await fs.readFile(bundlePath, "utf8"));
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(body);
        return;
      }
      if (req.method === "POST" && req.url === "/api/machine/pair") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(chunk as Buffer);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          pairing_code?: string;
        };
        receivedCodes.push(String(parsed.pairing_code ?? ""));
        const status = options.pairStatus ?? 200;
        const body =
          options.pairBody ??
          ({
            node_id: "node-bundle-test",
            token: SAMPLE_TOKEN,
            ws_path: "/api/machine/ws",
          } as const);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    return {
      origin: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/api/machine/ws`,
      receivedCodes,
    };
  }

  it("emits a self-contained ESM bundle matching generated TS exports and SHA-256", async () => {
    const bundleSource = await fs.readFile(bundlePath, "utf8");
    const expectedSha = createHash("sha256")
      .update(Buffer.from(bundleSource, "utf8"))
      .digest("hex");

    expect(bundleSource.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(expectedSha).toMatch(/^[0-9a-f]{64}$/);

    // Verify no relative or third-party imports exist in the bundle.
    const importRegex = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g;
    const dynamicImportRegex = /import\(\s*["']([^"']+)["']\s*\)/g;
    for (const regex of [importRegex, dynamicImportRegex]) {
      for (const match of bundleSource.matchAll(regex)) {
        expect(match[1]).toMatch(/^node:/);
      }
    }

    const shaFile = (await fs.readFile(bundleShaPath, "utf8")).trim();
    expect(shaFile).toBe(`${expectedSha}  machine-daemon.mjs`);

    const generated = await fs.readFile(generatedPath, "utf8");
    expect(generated).toContain(
      `export const MACHINE_BUNDLE_SHA256: string =\n  "${expectedSha}";`,
    );
    expect(generated).toContain('export const MACHINE_BUNDLE_VERSION: string = "0.1.0";');
    expect(generated).toContain(
      `export const MACHINE_BUNDLE_JS: string = ${JSON.stringify(bundleSource)};`,
    );
    expect(generated).toContain("export function buildInstallSh(");
    expect(generated).toContain("export function buildInstallPs1(");
    expect(generated).not.toMatch(/^import\s+.*from\s+["']\.\/installer/m);
  });

  it("supports --help, --version, and rejects invalid arguments", async () => {
    const help = await runNodeWithStdin([bundlePath, "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.trim()).toBe("Usage: node machine-daemon.mjs [pair [--replace]]");

    const version = await runNodeWithStdin([bundlePath, "--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.trim()).toBe("0.1.0");

    const bad = await runNodeWithStdin([bundlePath, "unknown"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("Usage: node machine-daemon.mjs [pair [--replace]]");
  });

  it("pairs end-to-end from an isolated directory without node_modules", async () => {
    const dir = await makeTempDir();
    const standaloneBundle = path.join(dir, "machine-daemon.mjs");
    await fs.copyFile(bundlePath, standaloneBundle);

    const workspace = path.join(dir, "workspace");
    const envFile = path.join(dir, ".env");
    const credsFile = path.join(dir, ".env.machine-credentials.json");
    const server = await startMockServer({});

    await fs.writeFile(
      envFile,
      [
        `MACHINE_WS_URL=${server.wsUrl}`,
        `MACHINE_WORKSPACE=${workspace}`,
        `MACHINE_ENV_FILE=${envFile}`,
        `MACHINE_CREDENTIALS_FILE=${credsFile}`,
      ].join("\n") + "\n",
      "utf8",
    );

    const pairRes = await runNodeWithStdin([standaloneBundle, "pair"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        HOME: dir,
        MACHINE_ENV_FILE: envFile,
      },
      stdin: `${SAMPLE_CODE}\n`,
    });

    expect(pairRes.exitCode).toBe(0);
    expect(pairRes.stdout).toContain("Paired. Credentials saved.");
    expect(server.receivedCodes).toEqual([SAMPLE_CODE]);

    const saved = JSON.parse(await fs.readFile(credsFile, "utf8")) as Record<string, string>;
    expect(saved).toEqual({
      node_id: "node-bundle-test",
      token: SAMPLE_TOKEN,
      ws_url: server.wsUrl,
    });

    // Running pair again without --replace must fail closed.
    const dupRes = await runNodeWithStdin([standaloneBundle, "pair"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        HOME: dir,
        MACHINE_ENV_FILE: envFile,
      },
      stdin: `${SAMPLE_CODE}\n`,
    });
    expect(dupRes.exitCode).toBe(1);
    expect(dupRes.stderr).toContain("--replace");

    // Replacing succeeds cleanly.
    const replaceRes = await runNodeWithStdin([standaloneBundle, "pair", "--replace"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        HOME: dir,
        MACHINE_ENV_FILE: envFile,
      },
      stdin: `${SAMPLE_CODE}-2\n`,
    });
    expect(replaceRes.exitCode).toBe(0);
    expect(server.receivedCodes).toEqual([SAMPLE_CODE, `${SAMPLE_CODE}-2`]);
  });

  it("handles server pairing failure cleanly without leaving temp files", async () => {
    const dir = await makeTempDir();
    const standaloneBundle = path.join(dir, "machine-daemon.mjs");
    await fs.copyFile(bundlePath, standaloneBundle);

    const server = await startMockServer({
      pairStatus: 400,
      pairBody: { error: "sensitive-server-detail" },
    });
    const credsFile = path.join(dir, ".env.machine-credentials.json");
    const envFile = path.join(dir, ".env");
    await fs.writeFile(
      envFile,
      `MACHINE_WS_URL=${server.wsUrl}\nMACHINE_WORKSPACE=${path.join(dir, "workspace")}\nMACHINE_CREDENTIALS_FILE=${credsFile}\n`,
      "utf8",
    );

    const res = await runNodeWithStdin([standaloneBundle, "pair"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        MACHINE_ENV_FILE: envFile,
      },
      stdin: `${SAMPLE_CODE}\n`,
    });

    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("Pairing failed. Check the server and request a fresh code.");
    expect(res.stderr).not.toContain("sensitive-server-detail");
    const files = await fs.readdir(dir);
    expect(files.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    await expect(fs.access(credsFile)).rejects.toThrow();
  });
});

describe("Installer script generators", () => {
  const validSha = "a".repeat(64);
  const validOrigin = "https://shiguang.example.com";
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it("rejects unsafe origins, ws urls, hashes, and versions", () => {
    const unsafeOrigins = [
      "http://evil.example.com",
      "https://user:pass@shiguang.example.com",
      "https://shiguang.example.com/path?foo=bar",
      "https://shiguang.example.com#frag",
      "https://shiguang.example.com';id;#",
      "https://shiguang.example.com$(whoami)",
      "javascript:alert(1)",
      "not-a-url",
    ];
    for (const origin of unsafeOrigins) {
      expect(() => buildInstallSh({ origin, sha256: validSha, version: "0.1.0" })).toThrow();
      expect(() => buildInstallPs1({ origin, sha256: validSha, version: "0.1.0" })).toThrow();
    }

    expect(() =>
      buildInstallSh({ origin: validOrigin, sha256: "not-hex", version: "0.1.0" }),
    ).toThrow();
    expect(() =>
      buildInstallPs1({ origin: validOrigin, sha256: "a".repeat(63), version: "0.1.0" }),
    ).toThrow();
    expect(
      buildInstallPs1({
        origin: validOrigin,
        sha256: "ABCDEF".padEnd(64, "0"),
        version: "0.1.0",
      }),
    ).toContain(`$ExpectedSha256 = '${"abcdef".padEnd(64, "0")}'`);
    expect(() =>
      buildInstallSh({ origin: validOrigin, sha256: validSha, version: "1.0.0; rm -rf /" }),
    ).toThrow();
    expect(() =>
      buildInstallPs1({
        origin: validOrigin,
        sha256: validSha,
        version: "0.1.0",
        defaultWsUrl: "ws://public.example.com/api/machine/ws",
      }),
    ).toThrow();
  });

  it("generates hardened install.sh with valid syntax", async () => {
    const sh = buildInstallSh({
      origin: validOrigin,
      sha256: validSha,
      version: "0.1.0",
    });

    expect(sh).toContain("set -euo pipefail");
    expect(sh).toContain("umask 077");
    expect(sh).toContain(`EXPECTED_SHA256='${validSha}'`);
    expect(sh).toContain("CURL_PROTO='=https'");
    expect(sh).toContain("--max-redirs 0");
    expect(sh).toContain("env -u MACHINE_PAIRING_CODE");
    expect(sh).toContain("pair --replace");
    expect(sh).toContain("systemd");
    expect(sh).toContain("LaunchAgents");

    await runBash(sh, true);
    // Parsing alone misses a bracket expression that rejects every public hostname.
    const validation = sh.slice(sh.indexOf("reject_ctrl()"), sh.indexOf("systemd_quote()"));
    await runBash(`${validation}\nset -e
validate_ws_url 'wss://example.org/api/machine/ws'
validate_ws_url 'wss://demo.example.org:8443/api/machine/ws'
validate_ws_url 'wss://[::1]:8787/api/machine/ws'
if (validate_ws_url 'ws://example.org/api/machine/ws'); then exit 1; fi`);
  });

  it("skips systemd ownership preflight under --no-service", async () => {
    const sh = buildInstallSh({
      origin: validOrigin,
      sha256: validSha,
      version: "0.1.0",
    });
    const helperStart = sh.indexOf("reject_existing_service()");
    const helperEnd = sh.indexOf("main()", helperStart);
    const guardStart = sh.indexOf('if [[ "$os_name" == Linux', helperEnd);
    const guardEnd = sh.indexOf('if [[ "$os_name" == Linux && -e "$creds_file"', guardStart);
    expect(helperStart).toBeGreaterThanOrEqual(0);
    expect(helperEnd).toBeGreaterThan(helperStart);
    expect(guardStart).toBeGreaterThan(helperEnd);
    expect(guardEnd).toBeGreaterThan(guardStart);

    const helper = sh.slice(helperStart, helperEnd);
    const guard = sh.slice(guardStart, guardEnd);
    const goUnit =
      "[Service]\nExecStart=/usr/local/bin/shiguang-machine run --state-dir /var/lib/shiguang-machine/state --workspace /var/lib/shiguang-machine/workspace\n";
    const runGuard = (noService: 0 | 1) =>
      runBash(
        [
          helper,
          "set -euo pipefail",
          "check_guard() {",
          "  local os_name=Linux",
          `  local no_service=${noService}`,
          "  local uid=1000",
          '  local env_file="/tmp/shiguang-installer.env"',
          "  local q_node='\"/usr/bin/node\"'",
          "  local q_bundle='\"/tmp/shiguang-machine-daemon.mjs\"'",
          '  local HOME="$dir"',
          guard,
          "}",
          'dir="$(mktemp -d)"',
          'mkdir -p "$dir/.config/systemd/user"',
          "trap 'rm -rf -- \"$dir\"' EXIT",
          "cat > \"$dir/.config/systemd/user/shiguang-machine.service\" <<'UNIT'\n" +
            goUnit +
            "UNIT",
          "check_guard",
        ].join("\n"),
      );

    await expect(runGuard(1)).resolves.toBeDefined();
    const refused = await runGuard(0).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(Error);
    expect(refused).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("belongs to the Go client"),
    });
  });
  it("refuses Go or unknown systemd ownership before pairing", async () => {
    const sh = buildInstallSh({
      origin: validOrigin,
      sha256: validSha,
      version: "0.1.0",
    });
    const helperStart = sh.indexOf("reject_existing_service()");
    const helperEnd = sh.indexOf("main()", helperStart);
    expect(helperStart).toBeGreaterThanOrEqual(0);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helper = sh.slice(helperStart, helperEnd);
    const preflight = sh.indexOf('check_existing_service "$service_unit"', helperEnd);
    expect(preflight).toBeGreaterThan(helperEnd);
    expect(preflight).toBeLessThan(sh.indexOf("progress downloading"));
    expect(preflight).toBeLessThan(sh.indexOf('"$bundle_path" pair --replace'));

    const envFile = "/opt/legacy/.env";
    const node = '"/usr/bin/node"';
    const bundle = '"/opt/legacy/machine-daemon.mjs"';
    // Create the fixture in the same shell that opens it. No Windows-to-WSL cwd translation.
    const runCheck = (unit: string | null, action = "check_existing_service unit.service") =>
      runBash(
        [
          helper,
          "set -euo pipefail",
          `env_file='${envFile}'`,
          `q_node='${node}'`,
          `q_bundle='${bundle}'`,
          'dir="$(mktemp -d)"',
          'cd "$dir"',
          `trap 'rm -f -- unit.service unit.service.*; cd /; rmdir -- "$dir"' EXIT`,
          unit === null
            ? "ln -s missing unit.service; [[ -L unit.service && ! -e unit.service ]]"
            : `cat > unit.service <<'UNIT'\n${unit}\nUNIT\n[[ -s unit.service ]]`,
          action,
        ].join("\n"),
      );

    const goUnit =
      "[Service]\nExecStart=/usr/local/bin/shiguang-machine run --state-dir /var/lib/shiguang-machine/state --workspace /var/lib/shiguang-machine/workspace\n";
    const marker = "X-ShiGuang-Installer=legacy-node";
    const description = "Description=ShiGuang Personal Machine Daemon";
    const legacy = `[Unit]\n${description}\n${marker}\n[Service]\nEnvironmentFile=-${envFile}\nExecStart=${node} ${bundle}\n`;
    const refused = async (unit: string | null, message: string, action?: string) => {
      const error = await runCheck(unit, action).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ code: 1, stderr: expect.stringContaining(message) });
    };

    await refused(goUnit, "belongs to the Go client");
    await refused("[Service]\nExecStart=/usr/local/bin/other-client\n", "unknown ownership");
    await refused(null, "unknown ownership");
    await refused(legacy.replace(marker, marker + "-other"), "unknown ownership");
    await refused(
      legacy.replace(marker, "").replace(description, "#" + description),
      "unknown ownership",
    );
    await refused(legacy.replace(envFile, envFile + ".other"), "another installation");
    await refused(legacy.replace("[Service]", "[Install]"), "another installation");
    await refused(legacy.replace(node, '"/usr/local/bin/node"'), "another installation");
    await refused(legacy.replace("ExecStart=", "#ExecStart="), "another installation");
    await refused(legacy.trimEnd() + " --other", "another installation");
    await refused(legacy + "ExecStart=/other\n", "another installation");
    await expect(runCheck(legacy)).resolves.toBeDefined();
    await expect(runCheck(legacy.replace(marker, ""))).resolves.toBeDefined();

    const install = 'install_service_unit unit.service <<< "replacement"';
    await refused(goUnit, "belongs to the Go client", install);
    await refused(null, "unknown ownership", install);
    await expect(
      runCheck(
        legacy,
        `mv unit.service unit.service.original
install_service_unit unit.service < unit.service.original
check_existing_service unit.service
${install}
[[ ! -L unit.service && "$(cat unit.service)" == replacement ]]`,
      ),
    ).resolves.toBeDefined();
  });

  it("keeps generated install.sh and install.ps1 behavior in sync with installer.ts", async () => {
    const options = {
      origin: validOrigin,
      sha256: validSha,
      version: "0.1.0",
    };
    const generatedTs = await fs.readFile(generatedPath, "utf8");
    const transpiled = ts.transpileModule(generatedTs, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    const modulePath = path.join(bundleDir, "machine-bundle.mjs");
    await fs.writeFile(modulePath, transpiled, "utf8");
    const probePath = path.join(bundleDir, "check-installer.mjs");
    await fs.writeFile(
      probePath,
      [
        'import { buildInstallPs1, buildInstallSh } from "./machine-bundle.mjs";',
        `const options = ${JSON.stringify(options)};`,
        "process.stdout.write(JSON.stringify({ sh: buildInstallSh(options), ps1: buildInstallPs1(options) }));",
      ].join("\n"),
      "utf8",
    );
    const probe = await runNodeWithStdin([probePath]);
    expect(probe.exitCode, probe.stderr).toBe(0);
    const parsed = JSON.parse(probe.stdout) as { sh: string; ps1: string };
    expect(parsed.sh).toBe(buildInstallSh(options));
    expect(parsed.ps1).toBe(buildInstallPs1(options));
  });
  it("generates hardened install.ps1 that parses cleanly in PowerShell", async () => {
    const ps1 = buildInstallPs1({
      origin: validOrigin,
      sha256: validSha,
      version: "0.1.0",
    });

    expect(ps1).toContain(`$ExpectedSha256 = '${validSha}'`);
    expect(ps1).toContain("Get-FileHash");
    expect(ps1).toContain("-MaximumRedirection 0");
    expect(ps1).toContain("Protect-PrivateFile");
    expect(ps1).toContain("UTF8Encoding]::new($false)");
    expect(ps1).toContain("Register-ScheduledTask");
    expect(ps1).not.toMatch(/\b(Invoke-Expression|iex)\b/i);

    if (process.platform === "win32") {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-ps1-syntax-"));
      tempDirs.push(dir);
      const scriptFile = path.join(dir, "install.ps1");
      await fs.writeFile(scriptFile, ps1, "utf8");
      const root = process.env.SystemRoot ?? "C:\\Windows";
      const psExe = path.join(root, "System32/WindowsPowerShell/v1.0/powershell.exe");
      const parseCmd = `
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($env:SCRIPT_PATH, [ref]$null, [ref]$errors)
        if ($errors -and $errors.Count -gt 0) {
          $errors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }
          exit 1
        }
      `;
      const { stderr } = await execFileAsync(
        psExe,
        ["-NoProfile", "-NonInteractive", "-Command", parseCmd],
        {
          windowsHide: true,
          env: { SystemRoot: root, SCRIPT_PATH: scriptFile },
        },
      );
      expect(stderr).toBe("");
    }
  });

  it.skipIf(process.platform !== "win32")(
    "runs install.ps1 end-to-end against a mock server and rejects tampered bundles",
    async () => {
      const bundleSource = await fs.readFile(bundlePath, "utf8");
      const realSha = createHash("sha256").update(Buffer.from(bundleSource, "utf8")).digest("hex");

      const receivedCodes: string[] = [];
      let currentBundle = bundleSource;
      const server = http.createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/api/machine/bundle.mjs") {
          res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
          res.end(currentBundle);
          return;
        }
        if (req.method === "POST" && req.url === "/api/machine/pair") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            pairing_code?: string;
          };
          receivedCodes.push(String(body.pairing_code ?? ""));
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              node_id: "node-ps1-test",
              token: SAMPLE_TOKEN,
              ws_path: "/api/machine/ws",
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      const origin = `http://127.0.0.1:${addr.port}`;

      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-ps1-e2e-"));
      tempDirs.push(dir);
      const installDir = path.join(dir, "installed");
      const ps1File = path.join(dir, "install.ps1");
      await fs.writeFile(
        ps1File,
        buildInstallPs1({ origin, sha256: realSha, version: "0.1.0" }),
        "utf8",
      );

      const root = process.env.SystemRoot ?? "C:\\Windows";
      const psExe = path.join(root, "System32/WindowsPowerShell/v1.0/powershell.exe");

      // 1. Happy path
      await execFileAsync(
        psExe,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          ps1File,
          "-Code",
          SAMPLE_CODE,
          "-InstallDir",
          installDir,
          "-NoService",
        ],
        { windowsHide: true },
      );

      expect(receivedCodes).toEqual([SAMPLE_CODE]);
      const envRaw = await fs.readFile(path.join(installDir, ".env"));
      // Ensure UTF-8 without BOM
      expect(envRaw[0]).not.toBe(0xef);
      const envText = envRaw.toString("utf8");
      expect(envText).toContain(`MACHINE_WS_URL=ws://127.0.0.1:${addr.port}/api/machine/ws`);
      expect(envText).not.toContain(SAMPLE_CODE);
      expect(envText).not.toContain(SAMPLE_TOKEN);
      const creds = JSON.parse(
        await fs.readFile(path.join(installDir, ".env.machine-credentials.json"), "utf8"),
      ) as Record<string, string>;
      expect(creds.node_id).toBe("node-ps1-test");
      expect(creds.token).toBe(SAMPLE_TOKEN);

      // 2. Tampered bundle must fail SHA-256 verification and never call /api/machine/pair
      const badDir = path.join(dir, "tampered");
      currentBundle = `${bundleSource}\n// tampered\n`;
      const beforeCount = receivedCodes.length;
      const failErr = await execFileAsync(
        psExe,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          ps1File,
          "-Code",
          SAMPLE_CODE,
          "-InstallDir",
          badDir,
          "-NoService",
        ],
        { windowsHide: true },
      ).catch((err: unknown) => err);

      expect(failErr).toBeInstanceOf(Error);
      expect((failErr as { stderr?: string }).stderr).toContain("SHA-256 verification failed");
      expect(receivedCodes.length).toBe(beforeCount);
      await expect(fs.access(path.join(badDir, "machine-daemon.mjs"))).rejects.toThrow();
    },
    30_000,
  );
});
