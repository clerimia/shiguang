import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const archivePath = path.join(scriptsDir, "release-archive.mjs");

function withTempJson(obj, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-archive-test-"));
  const file = path.join(dir, "input.json");
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
  try {
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("generates public redacted release archive omitting private instance IDs, buckets, manifests, and secrets", () => {
  const input = {
    version: "v1.0.0",
    commitSha: "856f31a1234567890abcdef1234567890abcdef1",
    protocolMin: 1,
    protocolMax: 2,
    minimumGoClient: "v0.1.0",
    businessSchemaVersion: 1,
    runtimeSchemaVersion: 1,
    rollbackSafe: true,
    gates: {
      ciGate: "pass",
      e2e: "pass",
      migration: "pass",
      stagingSmoke: "pass",
      backupCheck: "pass",
    },
    // Private operational fields that must NEVER appear in public archive:
    instanceId: "do-private-instance-0123456789",
    accountId: "cf-account-secret-abcdef",
    bucketName: "shiguang-backup-private-prod",
    recoveryPointId: "rp-private-20261229-01",
    backupManifestKey: "backups/2026-12-29/manifest.enc.json",
    rawOpsLog: "Bearer sk-secret-token-never-leak cookie=shiguang_session=abc",
  };

  withTempJson(input, (file) => {
    const res = spawnSync(process.execPath, [archivePath, "--input", file], {
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /v1\.0\.0/);
    assert.match(res.stdout, /856f31a/);
    assert.match(res.stdout, /1\.\.2/);
    assert.match(res.stdout, /v0\.1\.0/);
    assert.match(res.stdout, /ciGate.*pass/i);
    assert.doesNotMatch(
      res.stdout,
      /do-private-instance|cf-account-secret|shiguang-backup-private-prod|rp-private-20261229|manifest\.enc\.json|sk-secret-token|shiguang_session/,
    );
  });
});

test("free text cannot be published via notes or client version", () => {
  for (const extra of [{ note: "internal host name" }, { minimumGoClient: "v0.1.0\nprivate-id" }]) {
    withTempJson(
      {
        version: "v1.0.0",
        commitSha: "a".repeat(40),
        protocolMin: 1,
        protocolMax: 2,
        minimumGoClient: "v0.1.0",
        businessSchemaVersion: 1,
        runtimeSchemaVersion: 1,
        ...extra,
      },
      (file) => {
        const result = spawnSync(process.execPath, [archivePath, "--input", file], {
          encoding: "utf8",
        });
        assert.equal(result.status, 1);
        assert.doesNotMatch(result.stdout + result.stderr, /internal host|private-id/);
      },
    );
  }
});

test("rejects archive input when secret/credential patterns appear in public summary fields", () => {
  const input = {
    version: "v1.0.0",
    commitSha: "856f31a1234567890abcdef1234567890abcdef1",
    protocolMin: 1,
    protocolMax: 2,
    minimumGoClient: "v0.1.0",
    businessSchemaVersion: 1,
    runtimeSchemaVersion: 1,
    rollbackSafe: true,
    note: "Verified using https://private.example.com?token=secret123",
    gates: {
      ciGate: "pass",
      e2e: "pass",
      migration: "pass",
      stagingSmoke: "pass",
      backupCheck: "pass",
    },
  };

  withTempJson(input, (file) => {
    const res = spawnSync(process.execPath, [archivePath, "--input", file], {
      encoding: "utf8",
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /private|secret|url|token/i);
  });
});
