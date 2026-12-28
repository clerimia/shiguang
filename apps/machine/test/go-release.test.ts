import { execFile } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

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

const testDir = path.dirname(fileURLToPath(import.meta.url));
const machineRoot = path.resolve(testDir, "..");
const repoRoot = path.resolve(machineRoot, "../..");
const buildScript = path.join(machineRoot, "scripts", "build-go-release.sh");
const verifyScript = path.join(machineRoot, "scripts", "verify-go-release.sh");
const workflowFile = path.join(repoRoot, ".github", "workflows", "machine-release.yml");

function elfBinary(arch: "amd64" | "arm64", marker = ""): Buffer {
  const buf = Buffer.alloc(64 + marker.length);
  // ELF64 little-endian magic
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf[6] = 1; // ELF version
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(arch === "amd64" ? 0x3e : 0xb7, 18);
  if (marker) buf.write(marker, 64, "utf8");
  return buf;
}

function runScript(scriptPath: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return execFileAsync(bash, [scriptPath, ...args], {
    cwd: repoRoot,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
}

describe("Go Machine independent signed release scripts", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeDir() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-go-release-"));
    tempDirs.push(dir);
    return dir;
  }

  async function createSignedRelease(version = "v1.2.3") {
    const dir = await makeDir();
    const outDir = path.join(dir, "release");
    await fs.mkdir(outDir, { recursive: true });
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const amd64 = elfBinary("amd64", version);
    const arm64 = elfBinary("arm64", version);
    await fs.writeFile(path.join(outDir, "shiguang-machine-linux-amd64"), amd64);
    await fs.writeFile(path.join(outDir, "shiguang-machine-linux-arm64"), arm64);
    const { createHash } = await import("node:crypto");
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const manifest = `${sha(amd64)}  shiguang-machine-linux-amd64\n${sha(arm64)}  shiguang-machine-linux-arm64\n`;
    await fs.writeFile(path.join(outDir, "SHA256SUMS"), manifest, "utf8");
    const sig = sign("sha256", Buffer.from(manifest, "utf8"), privateKey);
    await fs.writeFile(path.join(outDir, "SHA256SUMS.sig"), sig);
    const pubFile = path.join(dir, "release.pub");
    await fs.writeFile(pubFile, publicKey, "utf8");
    return { dir, outDir, pubFile, publicKey, privateKey, manifest };
  }

  it("verifies a complete signed amd64+arm64 release and emits evidence", async () => {
    const { outDir, pubFile } = await createSignedRelease("v1.2.3");
    const { stdout } = await runScript(verifyScript, [
      "--dir",
      outDir,
      "--version",
      "v1.2.3",
      "--public-key-file",
      pubFile,
    ]);
    const evidence = JSON.parse(stdout.trim()) as {
      version: string;
      signature_verified: boolean;
      assets: Record<string, { sha256: string; arch: string }>;
    };
    expect(evidence.version).toBe("v1.2.3");
    expect(evidence.signature_verified).toBe(true);
    expect(evidence.assets["shiguang-machine-linux-amd64"]?.arch).toBe("amd64");
    expect(evidence.assets["shiguang-machine-linux-arm64"]?.arch).toBe("arm64");
    expect(evidence.assets["shiguang-machine-linux-amd64"]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  async function expectRejected(args: string[], expectedMessage: string) {
    let stderr = "";
    let failed = false;
    try {
      await runScript(verifyScript, args);
    } catch (err) {
      failed = true;
      stderr = (err as { stderr?: string }).stderr ?? "";
    }
    expect(failed).toBe(true);
    expect(stderr).toContain(expectedMessage);
  }

  it("rejects non-canonical versions, bad signatures, missing files, and wrong architecture", async () => {
    const { outDir, pubFile, privateKey, manifest } = await createSignedRelease("v1.2.3");

    for (const badVersion of ["latest", "v01.2.3", "v1.2.3-rc1", "1.2.3"]) {
      await expectRejected(
        ["--dir", outDir, "--version", badVersion, "--public-key-file", pubFile],
        "Invalid canonical release version",
      );
    }

    // Tampered signature
    const sigPath = path.join(outDir, "SHA256SUMS.sig");
    const origSig = await fs.readFile(sigPath);
    const badSig = Buffer.from(origSig);
    badSig[0] = (badSig[0]! ^ 0xff) & 0xff;
    await fs.writeFile(sigPath, badSig);
    await expectRejected(
      ["--dir", outDir, "--version", "v1.2.3", "--public-key-file", pubFile],
      "Invalid release signature",
    );
    await fs.writeFile(sigPath, origSig);

    // Wrong signing key
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    await fs.writeFile(sigPath, sign("sha256", Buffer.from(manifest, "utf8"), other.privateKey));
    await expectRejected(
      ["--dir", outDir, "--version", "v1.2.3", "--public-key-file", pubFile],
      "Invalid release signature",
    );
    await fs.writeFile(sigPath, origSig);

    // Missing file
    const armPath = path.join(outDir, "shiguang-machine-linux-arm64");
    const armBytes = await fs.readFile(armPath);
    await fs.unlink(armPath);
    await expectRejected(
      ["--dir", outDir, "--version", "v1.2.3", "--public-key-file", pubFile],
      "Missing release artifact: shiguang-machine-linux-arm64",
    );

    // Wrong ELF architecture placed under arm64 even if re-hashed and re-signed
    await fs.writeFile(armPath, elfBinary("amd64"));
    const amdBytes = await fs.readFile(path.join(outDir, "shiguang-machine-linux-amd64"));
    const { createHash } = await import("node:crypto");
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const swappedManifest = `${sha(amdBytes)}  shiguang-machine-linux-amd64\n${sha(elfBinary("amd64"))}  shiguang-machine-linux-arm64\n`;
    await fs.writeFile(path.join(outDir, "SHA256SUMS"), swappedManifest, "utf8");
    await fs.writeFile(sigPath, sign("sha256", Buffer.from(swappedManifest, "utf8"), privateKey));
    await expectRejected(
      ["--dir", outDir, "--version", "v1.2.3", "--public-key-file", pubFile],
      "Release binary architecture mismatch for shiguang-machine-linux-arm64",
    );
    await fs.writeFile(armPath, armBytes);
  });

  it("wires workflow release creation through the build/verify scripts as a draft with protected secrets", async () => {
    const workflow = await fs.readFile(workflowFile, "utf8");
    expect(workflow).toContain("environment: machine-release");
    expect(workflow).toContain("secrets.MACHINE_SIGNING_KEY");
    expect(workflow).toContain("vars.MACHINE_RELEASE_PUBLIC_KEY");
    expect(workflow).toContain("--draft");
    expect(workflow).toContain("../scripts/build-go-release.sh");
    expect(workflow).toContain("../scripts/verify-go-release.sh");
  });

  it("builds, signs, and verifies real linux/amd64 and linux/arm64 binaries when Go is installed", async () => {
    const hasGo = await execFileAsync(bash, ["-c", "command -v go >/dev/null 2>&1"], {
      windowsHide: true,
    })
      .then(() => true)
      .catch(() => false);
    if (!hasGo) return;

    const dir = await makeDir();
    const outDir = path.join(dir, "out");
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const pubFile = path.join(dir, "release.pub");
    await fs.writeFile(pubFile, publicKey, "utf8");

    await runScript(buildScript, ["--version", "v0.9.0", "--out-dir", outDir], {
      MACHINE_SIGNING_KEY: privateKey,
      MACHINE_RELEASE_PUBLIC_KEY: publicKey,
    });
    const { stdout } = await runScript(verifyScript, [
      "--dir",
      outDir,
      "--version",
      "v0.9.0",
      "--public-key-file",
      pubFile,
    ]);
    const evidence = JSON.parse(stdout.trim()) as {
      version: string;
      signature_verified: boolean;
    };
    expect(evidence.version).toBe("v0.9.0");
    expect(evidence.signature_verified).toBe(true);
    // Signing key must never be written into the release artifact directory.
    const files = await fs.readdir(outDir);
    expect(files.sort()).toEqual([
      "SHA256SUMS",
      "SHA256SUMS.sig",
      "shiguang-machine-linux-amd64",
      "shiguang-machine-linux-arm64",
    ]);
  }, 60_000);
});
